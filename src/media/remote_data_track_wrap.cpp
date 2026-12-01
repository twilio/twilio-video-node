#include "remote_data_track_wrap.h"
#include <twilio/media/data_track_observer.h>
#include <algorithm>
#include <cstdint>
#include <limits>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace twilio_video_node {
namespace {

// DataTrack reports an unset option as UINT16_MAX, indistinguishable from a
// publisher's 65535. Both read back as unset.
Napi::Value SubscribedOptionOrNull(Napi::Env env, uint16_t value) {
    if (value == std::numeric_limits<uint16_t>::max()) {
        return env.Null();
    }
    return Napi::Number::New(env, value);
}

// A remote peer sets the message rate and a message can be 64 KB, so a stalled
// event loop must not buffer them without limit. The queue drops the oldest
// message. The drop warning in lib/remote_track.ts names this bound.
constexpr size_t kMaxQueuedMessages = 1024;

}

class RemoteDataTrackObserverImpl : public twilio::media::RemoteDataTrackObserver {
public:
    RemoteDataTrackObserverImpl() = default;

    // Registers `wrap` to receive future messages, alongside any other wrap
    // already registered. Unlike a RemoteParticipant, a data track's JS wrap is
    // not cached: reading a participant's dataTracks builds a fresh wrap on
    // every call, by design, matching RemoteVideoTrack/RemoteAudioTrack. Each
    // one the caller independently obtains and calls onMessage() on should
    // independently receive messages, the same way more than one video sink
    // can be attached to a single video track. A wrap registers only while it
    // has a message callback, so the wraps nobody listens on queue nothing.
    void bind(RemoteDataTrackWrap* wrap, AsyncContext* ctx, std::shared_ptr<std::atomic<bool>> alive) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_->load(std::memory_order_acquire)) return;
        targets_.push_back({wrap, ctx, std::move(alive)});
    }

    // Removes `wrap` from delivery. Called when its message callback is
    // removed, and from its destructor before its AsyncContext is destroyed,
    // so dispatch() is never called against a dangling pointer.
    void unbind(RemoteDataTrackWrap* wrap) {
        std::lock_guard<std::mutex> lock(mutex_);
        targets_.erase(std::remove_if(targets_.begin(), targets_.end(),
                                      [wrap](const Target& t) { return t.wrap == wrap; }),
                       targets_.end());
    }

    // Called once, when the track itself is unsubscribed. No wrap can receive
    // further messages after this.
    void close() {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_->load(std::memory_order_acquire)) return;
        closed_->store(true, std::memory_order_release);
        targets_.clear();
    }

    void onMessage(twilio::media::RemoteDataTrack* track, const std::string& message) override {
        forEachTarget([&message](const Target& target, std::shared_ptr<std::atomic<bool>> closed) {
            RemoteDataTrackWrap* wrap = target.wrap;
            auto alive = target.alive;
            target.ctx->dispatch([wrap, alive, closed, message](Napi::Env env) {
                if (!alive->load(std::memory_order_acquire)) return;
                if (closed->load(std::memory_order_acquire)) return;
                wrap->onMessage(message);
            });
        });
    }

    void onMessage(twilio::media::RemoteDataTrack* track, const uint8_t* message, size_t size) override {
        std::vector<uint8_t> dataCopy(message, message + size);
        forEachTarget([&dataCopy](const Target& target, std::shared_ptr<std::atomic<bool>> closed) {
            RemoteDataTrackWrap* wrap = target.wrap;
            auto alive = target.alive;
            target.ctx->dispatch([wrap, alive, closed, dataCopy](Napi::Env env) {
                if (!alive->load(std::memory_order_acquire)) return;
                if (closed->load(std::memory_order_acquire)) return;
                wrap->onBufferMessage(dataCopy.data(), dataCopy.size());
            });
        });
    }

private:
    struct Target {
        RemoteDataTrackWrap* wrap;
        AsyncContext* ctx;
        std::shared_ptr<std::atomic<bool>> alive;
    };

    // Drops targets whose wrap has been collected, then runs `dispatchTo` for
    // each of the rest. A wrap unregisters itself from its destructor, so a
    // dead target here only means the flag was cleared while a message was
    // already on its way in.
    template <typename F>
    void forEachTarget(F dispatchTo) {
        if (closed_->load(std::memory_order_acquire)) return;

        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_->load(std::memory_order_acquire)) return;

        targets_.erase(std::remove_if(targets_.begin(), targets_.end(),
                                      [](const Target& t) {
                                          return !t.alive->load(std::memory_order_acquire);
                                      }),
                       targets_.end());

        for (const auto& target : targets_) {
            dispatchTo(target, closed_);
        }
    }

    std::vector<Target> targets_;
    // Shared so a queued message can check it on the JS thread. The message
    // queues are per wrap and the unsubscribe that closes this observer arrives
    // on the participant's queue, so a message dispatched just before the close
    // can still be waiting afterwards, and must not be delivered.
    std::shared_ptr<std::atomic<bool>> closed_ = std::make_shared<std::atomic<bool>>(false);
    std::mutex mutex_;
};

namespace {

// Keyed by native track identity, not by Track SID: two Rooms in one process
// subscribed to the same publication get separate RemoteDataTrack objects that
// report the same SID, and each needs its own observer. Both handles are weak,
// so a registration never outlives what it refers to; the wraps for a track
// own its observer between them. `track` is kept alongside so an entry left
// behind by a freed track cannot be mistaken for a live one if the allocator
// hands the same address to a new track.
struct DataTrackRegistration {
    std::weak_ptr<twilio::media::RemoteDataTrack> track;
    std::weak_ptr<RemoteDataTrackObserverImpl> observer;
};

std::mutex g_dataTrackObserversMutex;
std::unordered_map<const twilio::media::RemoteDataTrack*, DataTrackRegistration> g_dataTrackObservers;

// Requires g_dataTrackObserversMutex. Nothing else erases entries for tracks
// that went away without an unsubscribe, such as a Room disposed mid-call.
void pruneDataTrackObservers() {
    for (auto it = g_dataTrackObservers.begin(); it != g_dataTrackObservers.end(); ) {
        if (it->second.track.expired() || it->second.observer.expired()) {
            it = g_dataTrackObservers.erase(it);
        } else {
            ++it;
        }
    }
}

}  // namespace

Napi::FunctionReference RemoteDataTrackWrap::constructor_;

void RemoteDataTrackWrap::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "RemoteDataTrack", {
        InstanceAccessor("name", &RemoteDataTrackWrap::GetName, nullptr),
        InstanceAccessor("kind", &RemoteDataTrackWrap::GetKind, nullptr),
        InstanceAccessor("sid", &RemoteDataTrackWrap::GetSid, nullptr),
        InstanceAccessor("maxPacketLifeTime", &RemoteDataTrackWrap::GetMaxPacketLifeTime, nullptr),
        InstanceAccessor("maxRetransmits", &RemoteDataTrackWrap::GetMaxRetransmits, nullptr),
        InstanceAccessor("reliable", &RemoteDataTrackWrap::IsReliable, nullptr),
        InstanceAccessor("ordered", &RemoteDataTrackWrap::IsOrdered, nullptr),
        InstanceMethod("onMessage", &RemoteDataTrackWrap::OnMessage),
        InstanceMethod("removeMessageCallback", &RemoteDataTrackWrap::RemoveMessageCallback),
    });

    constructor_ = Napi::Persistent(func);
    constructor_.SuppressDestruct();
    exports.Set("RemoteDataTrack", func);
}

Napi::Object RemoteDataTrackWrap::NewInstance(Napi::Env env, std::shared_ptr<twilio::media::RemoteDataTrack> track) {
    Napi::EscapableHandleScope scope(env);

    Napi::Object obj = constructor_.New({});
    RemoteDataTrackWrap* wrap = Napi::ObjectWrap<RemoteDataTrackWrap>::Unwrap(obj);
    wrap->track_ = track;
    wrap->asyncContext_ = std::make_unique<AsyncContext>(env, kMaxQueuedMessages);

    std::shared_ptr<RemoteDataTrackObserverImpl> observer;
    {
        std::lock_guard<std::mutex> lock(g_dataTrackObserversMutex);

        auto it = g_dataTrackObservers.find(track.get());
        if (it != g_dataTrackObservers.end() && it->second.track.lock() == track) {
            observer = it->second.observer.lock();
        }

        if (!observer) {
            pruneDataTrackObservers();
            observer = std::make_shared<RemoteDataTrackObserverImpl>();
            track->setObserver(observer);
            g_dataTrackObservers[track.get()] = {track, observer};
        }
    }
    wrap->observer_ = observer;

    return scope.Escape(obj).ToObject();
}

void RemoteDataTrackWrap::CloseObserver(std::shared_ptr<twilio::media::RemoteDataTrack> track) {
    track->setObserver(std::weak_ptr<twilio::media::RemoteDataTrackObserver>());

    std::lock_guard<std::mutex> lock(g_dataTrackObserversMutex);
    auto it = g_dataTrackObservers.find(track.get());
    if (it == g_dataTrackObservers.end()) return;

    if (auto observer = it->second.observer.lock()) {
        observer->close();
    }
    g_dataTrackObservers.erase(it);
}

RemoteDataTrackWrap::RemoteDataTrackWrap(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<RemoteDataTrackWrap>(info) {
}

RemoteDataTrackWrap::~RemoteDataTrackWrap() {
    alive_->store(false, std::memory_order_release);
    // Removes this wrap from delivery, but the observer itself is not owned by
    // any one wrap: it is detached from the track and closed once,
    // deterministically, when the track is unsubscribed (see CloseObserver),
    // since a track can have zero or many live wraps for it at any moment.
    if (observer_) {
        observer_->unbind(this);
    }
    if (asyncContext_) {
        asyncContext_->close();
    }
}

uint64_t RemoteDataTrackWrap::takeDroppedCount() {
    uint64_t total = asyncContext_->droppedCount();
    uint64_t dropped = total - reportedDropped_;
    reportedDropped_ = total;
    return dropped;
}

// Drops are taken even with no callback set, so a listener added later is not
// told about messages that arrived before it.
void RemoteDataTrackWrap::onMessage(const std::string& message) {
    uint64_t dropped = takeDroppedCount();
    if (messageCallback_.IsEmpty()) return;
    Napi::Env env = messageCallback_.Env();
    Napi::HandleScope scope(env);
    messageCallback_.Call({Napi::String::New(env, message),
                           Napi::Number::New(env, static_cast<double>(dropped))});
}

void RemoteDataTrackWrap::onBufferMessage(const uint8_t* data, size_t length) {
    uint64_t dropped = takeDroppedCount();
    if (messageCallback_.IsEmpty()) return;
    Napi::Env env = messageCallback_.Env();
    Napi::HandleScope scope(env);
    auto buffer = Napi::Buffer<uint8_t>::Copy(env, data, length);
    messageCallback_.Call({buffer, Napi::Number::New(env, static_cast<double>(dropped))});
}

Napi::Value RemoteDataTrackWrap::GetKind(const Napi::CallbackInfo& info) {
    return Napi::String::New(info.Env(), "data");
}

Napi::Value RemoteDataTrackWrap::GetName(const Napi::CallbackInfo& info) {
    if (!track_) return info.Env().Undefined();
    return Napi::String::New(info.Env(), track_->getName());
}

Napi::Value RemoteDataTrackWrap::GetSid(const Napi::CallbackInfo& info) {
    if (!track_) return info.Env().Undefined();
    return Napi::String::New(info.Env(), track_->getSid());
}

Napi::Value RemoteDataTrackWrap::GetMaxPacketLifeTime(const Napi::CallbackInfo& info) {
    // Null, not undefined: the JS type for this property is `number | null`.
    if (!track_) return info.Env().Null();
    return SubscribedOptionOrNull(info.Env(), track_->getMaxPacketLifeTime());
}

Napi::Value RemoteDataTrackWrap::GetMaxRetransmits(const Napi::CallbackInfo& info) {
    if (!track_) return info.Env().Null();
    return SubscribedOptionOrNull(info.Env(), track_->getMaxRetransmits());
}

Napi::Value RemoteDataTrackWrap::IsReliable(const Napi::CallbackInfo& info) {
    if (!track_) return Napi::Boolean::New(info.Env(), false);
    return Napi::Boolean::New(info.Env(), track_->isReliable());
}

Napi::Value RemoteDataTrackWrap::IsOrdered(const Napi::CallbackInfo& info) {
    if (!track_) return Napi::Boolean::New(info.Env(), false);
    return Napi::Boolean::New(info.Env(), track_->isOrdered());
}

Napi::Value RemoteDataTrackWrap::OnMessage(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Expected callback function").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    messageCallback_.Reset();
    messageCallback_ = Napi::Persistent(info[0].As<Napi::Function>());
    if (!bound_ && observer_) {
        observer_->bind(this, asyncContext_.get(), alive_);
        bound_ = true;
    }

    return env.Undefined();
}

Napi::Value RemoteDataTrackWrap::RemoveMessageCallback(const Napi::CallbackInfo& info) {
    messageCallback_.Reset();
    if (bound_) {
        observer_->unbind(this);
        bound_ = false;
    }
    return info.Env().Undefined();
}

}

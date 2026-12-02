#include "remote_participant_wrap.h"
#include "../media/remote_video_track_wrap.h"
#include "../media/remote_audio_track_wrap.h"
#include "../media/remote_data_track_wrap.h"
#include "../common/error.h"
#include <vector>

namespace twilio_video_node {

namespace {

// The publication state an event reports, read once on the thread the callback
// arrived on. Reading it later, from the JS thread, would race the signaling
// thread still mutating the publication: a track unpublished right after being
// subscribed would report its own trackSubscribed as not subscribed.
struct PublicationSnapshot {
    std::string trackSid;
    std::string trackName;
    bool enabled;
    bool subscribed;
};

template <typename Publication>
PublicationSnapshot SnapshotPublication(const std::shared_ptr<Publication>& pub) {
    return {pub->getTrackSid(), pub->getTrackName(), pub->isTrackEnabled(), pub->isTrackSubscribed()};
}

// Builds the publication object every publication-carrying event ships. It
// mirrors the shape the track collection getters return. `trackValue` is empty
// when the caller has no track to attach; when it is present it is the same
// object the surrounding payload exposes, so a listener never sees two wrappers
// for one track.
Napi::Object MakePublicationObject(Napi::Env env, const PublicationSnapshot& snapshot,
                                   const char* kind, Napi::Value trackValue) {
    auto publication = Napi::Object::New(env);
    publication.Set("trackSid", Napi::String::New(env, snapshot.trackSid));
    publication.Set("trackName", Napi::String::New(env, snapshot.trackName));
    publication.Set("kind", Napi::String::New(env, kind));
    publication.Set("isTrackEnabled", Napi::Boolean::New(env, snapshot.enabled));
    publication.Set("isSubscribed", Napi::Boolean::New(env, snapshot.subscribed));
    // Only while subscribed, matching the track collection getters and
    // RemoteTrackPublication.track. On trackUnsubscribed the publication
    // reports isSubscribed false, so its track has to be absent; the event's
    // own track argument is how a listener reaches the track it just lost.
    if (snapshot.subscribed && !trackValue.IsEmpty()) {
        publication.Set("track", trackValue);
    }
    return publication;
}

// Builds the `{ track, publication }` payload the subscribe/unsubscribe events
// carry, sharing the track object rather than wrapping it twice.
template <typename TrackWrap, typename Track>
Napi::Object MakeSubscriptionPayload(Napi::Env env, const PublicationSnapshot& snapshot,
                                     const char* kind, const std::shared_ptr<Track>& track) {
    Napi::Value trackValue = TrackWrap::NewInstance(env, track);

    auto payload = Napi::Object::New(env);
    payload.Set("track", trackValue);
    payload.Set("publication", MakePublicationObject(env, snapshot, kind, trackValue));
    return payload;
}

}  // namespace

class RemoteParticipantObserverImpl : public twilio::video::RemoteParticipantObserver {
    // Either an event to emit (name plus optional createArgs) or, when rawFn is
    // set, work to run on the queue without emitting anything.
    struct PendingEvent {
        std::string name;
        std::function<Napi::Value(Napi::Env)> createArgs;
        std::function<void(Napi::Env)> rawFn;
    };

public:
    RemoteParticipantObserverImpl() = default;

    // Adopts the JS wrap and replays whatever arrived before it existed, in
    // order. Runs on the JS thread; the replayed events go through the same
    // queue as live ones, so ordering relative to later events is preserved.
    //
    // A no-op if another wrap is already bound. The same observer can be handed
    // to more than one wrap for the same participant (a room.participants or
    // room.dominantSpeaker read can produce a new wrap for a participant that
    // already has one), and only the first bound wrap should receive events;
    // rebinding would silently redirect delivery away from whichever wrap the
    // caller is already holding a reference to. Returns whether this call
    // became the bound wrap, so the caller knows whether it owns the binding.
    bool bind(RemoteParticipantWrap* wrap, AsyncContext* ctx, std::shared_ptr<std::atomic<bool>> alive) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_.load(std::memory_order_acquire) || wrap_ != nullptr) return false;
        wrap_ = wrap;
        ctx_ = ctx;
        alive_ = std::move(alive);

        // Replay while still holding the lock. Releasing it first would let a
        // signaling thread callback arriving mid-replay see a bound wrap and
        // reach the queue ahead of these older events.
        std::vector<PendingEvent> replay;
        replay.swap(pending_);
        for (auto& event : replay) {
            enqueueLocked(std::move(event));
        }
        return true;
    }

    bool isClosed() const { return closed_.load(std::memory_order_acquire); }

    void close() {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_.load(std::memory_order_acquire)) return;
        closed_.store(true, std::memory_order_release);
        wrap_ = nullptr;
        ctx_ = nullptr;
        pending_.clear();
    }

    // Runs fn through this participant's own queue, the same one dispatchEvent()
    // uses, but without emitting anything. Lets a caller run something strictly
    // after this participant's own events, which two independent AsyncContext
    // instances cannot otherwise guarantee. Nothing here reaches JS as an event.
    void enqueueRaw(std::function<void(Napi::Env)> fn) {
        PendingEvent event;
        event.rawFn = std::move(fn);
        enqueue(std::move(event));
    }

    // Audio track events
    void onAudioTrackPublished(twilio::video::RemoteParticipant*,
                               std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteAudioTrackWrap>("trackPublished", pub, "audio");
    }
    void onAudioTrackUnpublished(twilio::video::RemoteParticipant*,
                                 std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteAudioTrackWrap>("trackUnpublished", pub, "audio");
    }
    void onAudioTrackEnabled(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteAudioTrackWrap>("trackEnabled", pub, "audio");
    }
    void onAudioTrackDisabled(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteAudioTrackWrap>("trackDisabled", pub, "audio");
    }
    void onAudioTrackSubscribed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub,
                                std::shared_ptr<twilio::media::RemoteAudioTrack> track) override {
        dispatchEvent("trackSubscribed", [snapshot = SnapshotPublication(pub), track](Napi::Env env) {
            return MakeSubscriptionPayload<RemoteAudioTrackWrap>(env, snapshot, "audio", track);
        });
    }
    void onAudioTrackSubscriptionFailed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub,
                                        const twilio::video::Error error) override {
        dispatchSubscriptionFailedEvent(pub, "audio", error.getCode(), error.getMessage());
    }
    void onAudioTrackUnsubscribed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteAudioTrackPublication> pub,
                                  std::shared_ptr<twilio::media::RemoteAudioTrack> track) override {
        dispatchEvent("trackUnsubscribed", [snapshot = SnapshotPublication(pub), track](Napi::Env env) {
            return MakeSubscriptionPayload<RemoteAudioTrackWrap>(env, snapshot, "audio", track);
        });
    }
    void onAudioTrackPublishPriorityChanged(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteAudioTrackPublication>,
                                            twilio::media::TrackPriority) override {}

    // Video track events
    void onVideoTrackPublished(twilio::video::RemoteParticipant*,
                               std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteVideoTrackWrap>("trackPublished", pub, "video");
    }
    void onVideoTrackUnpublished(twilio::video::RemoteParticipant*,
                                 std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteVideoTrackWrap>("trackUnpublished", pub, "video");
    }
    void onVideoTrackEnabled(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteVideoTrackWrap>("trackEnabled", pub, "video");
    }
    void onVideoTrackDisabled(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteVideoTrackWrap>("trackDisabled", pub, "video");
    }
    void onVideoTrackSubscribed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub,
                                std::shared_ptr<twilio::media::RemoteVideoTrack> track) override {
        dispatchEvent("trackSubscribed", [snapshot = SnapshotPublication(pub), track](Napi::Env env) {
            return MakeSubscriptionPayload<RemoteVideoTrackWrap>(env, snapshot, "video", track);
        });
    }
    void onVideoTrackSubscriptionFailed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub,
                                        const twilio::video::Error error) override {
        dispatchSubscriptionFailedEvent(pub, "video", error.getCode(), error.getMessage());
    }
    void onVideoTrackUnsubscribed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteVideoTrackPublication> pub,
                                  std::shared_ptr<twilio::media::RemoteVideoTrack> track) override {
        dispatchEvent("trackUnsubscribed", [snapshot = SnapshotPublication(pub), track](Napi::Env env) {
            return MakeSubscriptionPayload<RemoteVideoTrackWrap>(env, snapshot, "video", track);
        });
    }
    void onVideoTrackPublishPriorityChanged(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteVideoTrackPublication>,
                                            twilio::media::TrackPriority) override {}
    void onVideoTrackSwitchedOff(twilio::video::RemoteParticipant*,
                                 std::shared_ptr<twilio::media::RemoteVideoTrack> track) override {
        dispatchEvent("videoTrackSwitchedOff", [track](Napi::Env env) {
            return RemoteVideoTrackWrap::NewInstance(env, track);
        });
    }
    void onVideoTrackSwitchedOn(twilio::video::RemoteParticipant*,
                                std::shared_ptr<twilio::media::RemoteVideoTrack> track) override {
        dispatchEvent("videoTrackSwitchedOn", [track](Napi::Env env) {
            return RemoteVideoTrackWrap::NewInstance(env, track);
        });
    }

    // Data track events
    void onDataTrackPublished(twilio::video::RemoteParticipant*,
                              std::shared_ptr<twilio::media::RemoteDataTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteDataTrackWrap>("trackPublished", pub, "data");
    }
    void onDataTrackUnpublished(twilio::video::RemoteParticipant*,
                                std::shared_ptr<twilio::media::RemoteDataTrackPublication> pub) override {
        dispatchPublicationEvent<RemoteDataTrackWrap>("trackUnpublished", pub, "data");
    }
    void onDataTrackSubscribed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteDataTrackPublication> pub,
                                std::shared_ptr<twilio::media::RemoteDataTrack> track) override {
        dispatchEvent("trackSubscribed", [snapshot = SnapshotPublication(pub), track](Napi::Env env) {
            return MakeSubscriptionPayload<RemoteDataTrackWrap>(env, snapshot, "data", track);
        });
    }
    void onDataTrackSubscriptionFailed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteDataTrackPublication> pub,
                                       const twilio::video::Error error) override {
        dispatchSubscriptionFailedEvent(pub, "data", error.getCode(), error.getMessage());
    }
    void onDataTrackUnsubscribed(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteDataTrackPublication> pub,
                                 std::shared_ptr<twilio::media::RemoteDataTrack> track) override {
        dispatchEvent("trackUnsubscribed", [snapshot = SnapshotPublication(pub), track](Napi::Env env) {
            Napi::Value payload = MakeSubscriptionPayload<RemoteDataTrackWrap>(env, snapshot, "data", track);
            // Close deterministically here, after building this event's
            // payload, rather than waiting for some wrap's destructor. A data
            // track can have zero or many live wraps at once, so no individual
            // wrap's lifetime is the right signal for when to close it.
            RemoteDataTrackWrap::CloseObserver(track);
            return payload;
        });
    }
    void onDataTrackPublishPriorityChanged(twilio::video::RemoteParticipant*, std::shared_ptr<twilio::media::RemoteDataTrackPublication>,
                                           twilio::media::TrackPriority) override {}

    void onNetworkQualityLevelChanged(twilio::video::RemoteParticipant*,
                                      twilio::video::NetworkQualityLevel level) override {
        auto lvl = static_cast<int>(level);
        dispatchEvent("networkQualityLevelChanged", [lvl](Napi::Env env) {
            return Napi::Number::New(env, lvl);
        });
    }

private:
    void dispatchEvent(const std::string& eventName, std::function<Napi::Value(Napi::Env)> createArgs = nullptr) {
        PendingEvent event;
        event.name = eventName;
        event.createArgs = std::move(createArgs);
        enqueue(std::move(event));
    }

    void enqueue(PendingEvent event) {
        if (closed_.load(std::memory_order_acquire)) return;

        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_.load(std::memory_order_acquire)) return;

        // Buffer until bind() supplies the wrap. The createArgs lambdas only touch
        // Napi when invoked, so holding them off the JS thread is safe.
        if (!wrap_ || !ctx_) {
            pending_.push_back(std::move(event));
            return;
        }

        enqueueLocked(std::move(event));
    }

    // Requires mutex_ held and wrap_/ctx_ set.
    void enqueueLocked(PendingEvent event) {
        auto alive = alive_;
        ctx_->dispatch([this, alive, event](Napi::Env env) {
            if (!alive->load(std::memory_order_acquire)) return;
            if (closed_.load(std::memory_order_acquire) || !wrap_) return;
            if (event.rawFn) {
                event.rawFn(env);
                return;
            }
            Napi::Value arg = event.createArgs ? event.createArgs(env) : env.Undefined();
            wrap_->emitEvent(event.name, arg);
        });
    }

    // Ships the publication for the publish/unpublish/enable/disable events.
    // Both the state snapshot and getRemoteTrack() are read here, on the
    // signaling thread, because the publication must not be touched once the
    // lambda runs on the JS thread.
    template <typename TrackWrap, typename Publication>
    void dispatchPublicationEvent(const std::string& eventName,
                                  const std::shared_ptr<Publication>& pub, const char* kind) {
        // onVideoTrackEnabled calls the observer even when the publication is gone.
        if (!pub) return;
        dispatchEvent(eventName, [snapshot = SnapshotPublication(pub),
                                  track = pub->getRemoteTrack(), kind](Napi::Env env) {
            Napi::Value trackValue;
            if (track) trackValue = TrackWrap::NewInstance(env, track);
            return MakePublicationObject(env, snapshot, kind, trackValue);
        });
    }

    // The JS callback takes a single payload, so the error and publication ship
    // as one object. The snapshot is read here, on the signaling thread, for the
    // same reason dispatchPublicationEvent reads it here.
    template <typename Publication>
    void dispatchSubscriptionFailedEvent(const std::shared_ptr<Publication>& pub, const char* kind,
                                         uint32_t code, std::string message) {
        dispatchEvent("trackSubscriptionFailed", [snapshot = SnapshotPublication(pub), kind, code,
                                                  message = std::move(message)](Napi::Env env) {
            auto obj = Napi::Object::New(env);
            obj.Set("error", createTwilioErrorObject(env, code, message));
            // Subscription failed, so the publication carries no track.
            obj.Set("publication", MakePublicationObject(env, snapshot, kind, Napi::Value()));
            return obj;
        });
    }

    RemoteParticipantWrap* wrap_ = nullptr;
    AsyncContext* ctx_ = nullptr;
    std::shared_ptr<std::atomic<bool>> alive_;
    std::vector<PendingEvent> pending_;
    std::atomic<bool> closed_{false};
    std::mutex mutex_;
};

Napi::FunctionReference RemoteParticipantWrap::constructor_;

void RemoteParticipantWrap::Init(Napi::Env env, Napi::Object exports) {
    Napi::Function func = DefineClass(env, "RemoteParticipant", {
        InstanceAccessor("identity", &RemoteParticipantWrap::GetIdentity, nullptr),
        InstanceAccessor("sid", &RemoteParticipantWrap::GetSid, nullptr),
        InstanceAccessor("state", &RemoteParticipantWrap::GetState, nullptr),
        InstanceAccessor("networkQualityLevel", &RemoteParticipantWrap::GetNetworkQualityLevel, nullptr),
        InstanceAccessor("videoTracks", &RemoteParticipantWrap::GetVideoTracks, nullptr),
        InstanceAccessor("audioTracks", &RemoteParticipantWrap::GetAudioTracks, nullptr),
        InstanceAccessor("dataTracks", &RemoteParticipantWrap::GetDataTracks, nullptr),
        InstanceMethod("setEventCallback", &RemoteParticipantWrap::SetEventCallback),
    });

    constructor_ = Napi::Persistent(func);
    constructor_.SuppressDestruct();
    exports.Set("RemoteParticipant", func);
}

std::shared_ptr<RemoteParticipantObserverImpl> RemoteParticipantWrap::CreateObserver(
    std::shared_ptr<twilio::video::RemoteParticipant> participant) {
    auto observer = std::make_shared<RemoteParticipantObserverImpl>();
    participant->setObserver(observer);
    return observer;
}

void RemoteParticipantWrap::DispatchAfterPendingEvents(std::shared_ptr<RemoteParticipantObserverImpl> observer,
                                                       std::function<void(Napi::Env)> fn) {
    observer->enqueueRaw(std::move(fn));
}

void RemoteParticipantWrap::CloseObserver(const std::shared_ptr<RemoteParticipantObserverImpl>& observer) {
    if (observer) observer->close();
}

bool RemoteParticipantWrap::IsObserverClosed(const std::shared_ptr<RemoteParticipantObserverImpl>& observer) {
    return !observer || observer->isClosed();
}

Napi::Object RemoteParticipantWrap::NewInstance(Napi::Env env, std::shared_ptr<twilio::video::RemoteParticipant> participant,
                                               std::shared_ptr<RemoteParticipantObserverImpl> observer) {
    Napi::EscapableHandleScope scope(env);

    Napi::Object obj = constructor_.New({});
    RemoteParticipantWrap* wrap = Napi::ObjectWrap<RemoteParticipantWrap>::Unwrap(obj);
    wrap->participant_ = participant;
    // Unbounded: track and network quality events are paced by the server and
    // must not be dropped.
    wrap->asyncContext_ = std::make_unique<AsyncContext>(env, 0);
    wrap->observer_ = observer ? std::move(observer) : CreateObserver(participant);
    wrap->ownsObserverBinding_ = wrap->observer_->bind(wrap, wrap->asyncContext_.get(), wrap->alive_);

    return scope.Escape(obj).ToObject();
}

RemoteParticipantWrap::RemoteParticipantWrap(const Napi::CallbackInfo& info)
    : Napi::ObjectWrap<RemoteParticipantWrap>(info) {
}

RemoteParticipantWrap::~RemoteParticipantWrap() {
    alive_->store(false, std::memory_order_release);
    // Only the wrap bind() accepted may tear down the observer. The same
    // observer can be shared by more than one wrap for the same participant;
    // tearing it down here regardless of ownership would cut off the wrap that
    // actually owns it, since detaching the participant's observer and closing
    // it are both effective immediately and are not specific to this wrap.
    if (ownsObserverBinding_) {
        if (participant_) {
            participant_->setObserver(std::weak_ptr<twilio::video::RemoteParticipantObserver>());
        }
        if (observer_) {
            observer_->close();
        }
    }
    eventCallback_.Reset();
    if (asyncContext_) {
        asyncContext_->close();
    }
}

void RemoteParticipantWrap::emitEvent(const std::string& eventName, Napi::Value arg) {
    if (eventCallback_.IsEmpty()) return;
    Napi::Env env = eventCallback_.Value().Env();
    if (arg.IsEmpty() || arg.IsUndefined()) {
        eventCallback_.Call({Napi::String::New(env, eventName)});
    } else {
        eventCallback_.Call({Napi::String::New(env, eventName), arg});
    }
}

Napi::Value RemoteParticipantWrap::GetIdentity(const Napi::CallbackInfo& info) {
    if (!participant_) return info.Env().Undefined();
    return Napi::String::New(info.Env(), participant_->getIdentity());
}

Napi::Value RemoteParticipantWrap::GetSid(const Napi::CallbackInfo& info) {
    if (!participant_) return info.Env().Undefined();
    return Napi::String::New(info.Env(), participant_->getSid());
}

Napi::Value RemoteParticipantWrap::GetState(const Napi::CallbackInfo& info) {
    if (!participant_) return Napi::String::New(info.Env(), "disconnected");

    switch (participant_->getState()) {
        case twilio::video::Participant::State::kConnected:
            return Napi::String::New(info.Env(), "connected");
        case twilio::video::Participant::State::kReconnecting:
            return Napi::String::New(info.Env(), "reconnecting");
        case twilio::video::Participant::State::kDisconnected:
        default:
            return Napi::String::New(info.Env(), "disconnected");
    }
}

Napi::Value RemoteParticipantWrap::GetNetworkQualityLevel(const Napi::CallbackInfo& info) {
    if (!participant_) return info.Env().Null();

    auto level = participant_->getNetworkQualityLevel();
    if (level == twilio::video::kNetworkQualityLevelUnknown) {
        return info.Env().Null();
    }
    return Napi::Number::New(info.Env(), static_cast<int>(level));
}

Napi::Value RemoteParticipantWrap::GetVideoTracks(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (!participant_) return Napi::Array::New(env, 0);

    auto publications = participant_->getRemoteVideoTracks();
    auto array = Napi::Array::New(env, publications.size());

    uint32_t i = 0;
    for (const auto& pub : publications) {
        auto obj = Napi::Object::New(env);
        obj.Set("trackSid", Napi::String::New(env, pub->getTrackSid()));
        obj.Set("trackName", Napi::String::New(env, pub->getTrackName()));
        obj.Set("kind", Napi::String::New(env, "video"));
        obj.Set("isTrackEnabled", Napi::Boolean::New(env, pub->isTrackEnabled()));
        obj.Set("isSubscribed", Napi::Boolean::New(env, pub->isTrackSubscribed()));
        if (pub->isTrackSubscribed()) {
            obj.Set("track", RemoteVideoTrackWrap::NewInstance(env, pub->getRemoteTrack()));
        }
        array.Set(i++, obj);
    }

    return array;
}

Napi::Value RemoteParticipantWrap::GetAudioTracks(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (!participant_) return Napi::Array::New(env, 0);

    auto publications = participant_->getRemoteAudioTracks();
    auto array = Napi::Array::New(env, publications.size());

    uint32_t i = 0;
    for (const auto& pub : publications) {
        auto obj = Napi::Object::New(env);
        obj.Set("trackSid", Napi::String::New(env, pub->getTrackSid()));
        obj.Set("trackName", Napi::String::New(env, pub->getTrackName()));
        obj.Set("kind", Napi::String::New(env, "audio"));
        obj.Set("isTrackEnabled", Napi::Boolean::New(env, pub->isTrackEnabled()));
        obj.Set("isSubscribed", Napi::Boolean::New(env, pub->isTrackSubscribed()));
        if (pub->isTrackSubscribed()) {
            obj.Set("track", RemoteAudioTrackWrap::NewInstance(env, pub->getRemoteTrack()));
        }
        array.Set(i++, obj);
    }

    return array;
}

Napi::Value RemoteParticipantWrap::GetDataTracks(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (!participant_) return Napi::Array::New(env, 0);

    auto publications = participant_->getRemoteDataTracks();
    auto array = Napi::Array::New(env, publications.size());

    uint32_t i = 0;
    for (const auto& pub : publications) {
        auto obj = Napi::Object::New(env);
        obj.Set("trackSid", Napi::String::New(env, pub->getTrackSid()));
        obj.Set("trackName", Napi::String::New(env, pub->getTrackName()));
        obj.Set("kind", Napi::String::New(env, "data"));
        obj.Set("isTrackEnabled", Napi::Boolean::New(env, pub->isTrackEnabled()));
        obj.Set("isSubscribed", Napi::Boolean::New(env, pub->isTrackSubscribed()));
        if (pub->isTrackSubscribed()) {
            obj.Set("track", RemoteDataTrackWrap::NewInstance(env, pub->getRemoteTrack()));
        }
        array.Set(i++, obj);
    }

    return array;
}

Napi::Value RemoteParticipantWrap::SetEventCallback(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 1 || !info[0].IsFunction()) {
        Napi::TypeError::New(env, "Expected callback function").ThrowAsJavaScriptException();
        return env.Undefined();
    }

    eventCallback_ = Napi::Persistent(info[0].As<Napi::Function>());
    return env.Undefined();
}

}

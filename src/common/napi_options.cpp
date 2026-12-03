#include "napi_options.h"

#include <cmath>

namespace twilio_video_node {
namespace {

bool ThrowFieldType(Napi::Env env, const char* field, const char* expected) {
    Napi::TypeError::New(env, std::string(field) + " must be a " + expected)
        .ThrowAsJavaScriptException();
    return false;
}

}  // namespace

uint64_t BpsToKbps(uint64_t bps) {
    return (bps + 999) / 1000;
}

bool ReadOptionalString(Napi::Env env, const Napi::Object& options, const char* field,
                        std::optional<std::string>& out) {
    Napi::Value value = options.Get(field);
    if (value.IsUndefined()) return true;
    if (!value.IsString()) return ThrowFieldType(env, field, "string");
    out = value.As<Napi::String>().Utf8Value();
    return true;
}

bool ReadOptionalInt32(Napi::Env env, const Napi::Object& options, const char* field,
                       std::optional<int32_t>& out) {
    Napi::Value value = options.Get(field);
    if (value.IsUndefined() || value.IsNull()) return true;
    if (!value.IsNumber()) return ThrowFieldType(env, field, "number");
    out = value.As<Napi::Number>().Int32Value();
    return true;
}

bool ReadOptionalBool(Napi::Env env, const Napi::Object& options, const char* field,
                      std::optional<bool>& out) {
    Napi::Value value = options.Get(field);
    if (value.IsUndefined()) return true;
    if (!value.IsBoolean()) return ThrowFieldType(env, field, "boolean");
    out = value.As<Napi::Boolean>().Value();
    return true;
}

bool ReadBitrate(Napi::Env env, const Napi::Object& encodingParameters, const char* field,
                 unsigned long& out) {
    constexpr double kMaxSafe = 9007199254740991.0;
    Napi::Value value = encodingParameters.Get(field);
    if (value.IsUndefined()) return true;
    if (value.IsNull()) {
        out = 0;
        return true;
    }
    if (!value.IsNumber()) {
        Napi::TypeError::New(env, std::string("encodingParameters.") + field + " must be a number").ThrowAsJavaScriptException();
        return false;
    }
    double d = value.As<Napi::Number>().DoubleValue();
    if (!std::isfinite(d) || d != std::floor(d) || d < 0 || d > kMaxSafe) {
        Napi::RangeError::New(env, std::string("encodingParameters.") + field + " must be a non-negative integer <= Number.MAX_SAFE_INTEGER").ThrowAsJavaScriptException();
        return false;
    }
    out = static_cast<unsigned long>(BpsToKbps(static_cast<uint64_t>(d)));
    return true;
}

}  // namespace twilio_video_node

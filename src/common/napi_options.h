#pragma once

#include <napi.h>
#include <cstdint>
#include <optional>
#include <string>

namespace twilio_video_node {

// Readers for optional scalar properties on a JS options object.
//
// Absent or undefined leaves `out` empty; Has() reports a key set to undefined
// as present, so it is not usable here. A wrong-typed value throws a JS
// TypeError and returns false, and the caller must return without reading
// `out`. null is wrong-typed unless noted, per the types in lib/types.ts.

bool ReadOptionalString(Napi::Env env, const Napi::Object& options, const char* field,
                        std::optional<std::string>& out);

// Also accepts null as unset: the nullable number options exist so a value read
// back off a track can be passed straight into the factory again.
bool ReadOptionalInt32(Napi::Env env, const Napi::Object& options, const char* field,
                       std::optional<int32_t>& out);

bool ReadOptionalBool(Napi::Env env, const Napi::Object& options, const char* field,
                      std::optional<bool>& out);

// Converts a bitrate in bits per second, as the public API takes it, to the
// kilobits per second rtc-cpp reads. Rounds up, so only 0 (the engine's
// default) maps to 0.
uint64_t BpsToKbps(uint64_t bps);

// Reads an EncodingParameters bitrate in bits per second and stores it in
// `out` in kilobits per second (BpsToKbps). Absent or undefined leaves `out`
// unchanged, and null sets it to 0, the engine's default. Another non-number
// throws a TypeError, and a number that isn't an integer in
// [0, Number.MAX_SAFE_INTEGER] throws a RangeError.
bool ReadBitrate(Napi::Env env, const Napi::Object& encodingParameters, const char* field,
                 unsigned long& out);

}  // namespace twilio_video_node

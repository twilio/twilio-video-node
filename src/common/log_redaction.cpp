#include "log_redaction.h"

#include <twilio/log.h>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>

namespace twilio_video_node {

namespace {

// Every JWT starts with the base64url encoding of `{"`.
constexpr const char* kJwtPrefix = "eyJ";

bool IsBase64UrlChar(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' ||
           c == '_';
}

// Returns the end of a JWT (three base64url segments joined by dots) starting
// at `begin`, or `begin` if there isn't one.
size_t JwtEnd(const std::string& s, size_t begin) {
    size_t pos = begin;
    for (int segment = 0; segment < 3; ++segment) {
        if (segment > 0) {
            if (pos >= s.size() || s[pos] != '.') return begin;
            ++pos;
        }
        size_t start = pos;
        while (pos < s.size() && IsBase64UrlChar(s[pos])) ++pos;
        if (pos == start) return begin;
    }
    return pos;
}

std::string RedactAccessTokens(const std::string& message) {
    std::string out;
    size_t copied = 0;
    size_t pos = message.find(kJwtPrefix);
    while (pos != std::string::npos) {
        size_t end = JwtEnd(message, pos);
        if (end == pos) {
            pos = message.find(kJwtPrefix, pos + 1);
            continue;
        }
        out.append(message, copied, pos - copied);
        out.append("<redacted>");
        copied = end;
        pos = message.find(kJwtPrefix, end);
    }
    out.append(message, copied, std::string::npos);
    return out;
}

// ICE server entries hold the TURN credential under this key.
constexpr const char* kCredentialKey = "credential";

// If the `"credential"` key starting at `pos` has a string value, sets
// [*begin, *end) to that value. Also matches JSON logged inside a JSON string,
// where each quote appears as \".
bool IsJsonSpace(char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

bool CredentialValue(const std::string& s, size_t pos, size_t* begin, size_t* end) {
    if (pos == 0 || s[pos - 1] != '"') return false;
    const std::string quote = (pos >= 2 && s[pos - 2] == '\\') ? "\\\"" : "\"";
    size_t p = pos + std::strlen(kCredentialKey);
    if (s.compare(p, quote.size(), quote) != 0) return false;
    p += quote.size();
    while (p < s.size() && IsJsonSpace(s[p])) ++p;
    if (p >= s.size() || s[p] != ':') return false;
    ++p;
    while (p < s.size() && IsJsonSpace(s[p])) ++p;
    if (s.compare(p, quote.size(), quote) != 0) return false;
    p += quote.size();
    const size_t close = s.find(quote, p);
    if (close == std::string::npos) return false;
    *begin = p;
    *end = close;
    return true;
}

std::string RedactTurnCredentials(const std::string& message) {
    std::string out;
    size_t copied = 0;
    size_t pos = message.find(kCredentialKey);
    while (pos != std::string::npos) {
        size_t begin = 0;
        size_t end = 0;
        if (CredentialValue(message, pos, &begin, &end)) {
            out.append(message, copied, begin - copied);
            out.append("<redacted>");
            copied = end;
            pos = message.find(kCredentialKey, end);
        } else {
            pos = message.find(kCredentialKey, pos + 1);
        }
    }
    out.append(message, copied, std::string::npos);
    return out;
}

class RedactingLogger : public twilio::Logger {
public:
    explicit RedactingLogger(std::shared_ptr<twilio::Logger> next) : next_(std::move(next)) {}

    void log(const twilio::LogParameters& params) override {
        if (params.message.find(kJwtPrefix) == std::string::npos &&
            params.message.find(kCredentialKey) == std::string::npos) {
            next_->log(params);
            return;
        }
        twilio::LogParameters redacted = params;
        redacted.message = RedactTurnCredentials(RedactAccessTokens(params.message));
        next_->log(redacted);
    }

private:
    std::shared_ptr<twilio::Logger> next_;
};

}  // namespace

void InstallLogRedaction() {
    static std::once_flag once;
    std::call_once(once, [] { twilio::setLogger(std::make_shared<RedactingLogger>(twilio::getLogger())); });
}

}

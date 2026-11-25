#pragma once

namespace twilio_video_node {

/**
 * Replaces access tokens and TURN credentials in the native SDK's log output
 * with `<redacted>`. Later calls do nothing.
 */
void InstallLogRedaction();

}

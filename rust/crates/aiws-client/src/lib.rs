//! How `aiws` reaches the control service: the control URL (flag, `AIWS_CONTROL_URL`, the local `service.lock`, the
//! default), the credential (`AIWS_CONTROL_TOKEN`, or the file `AIWS_CONTROL_TOKEN_FILE` names, read again after a
//! refusal), the HTTP client and the mapping of API errors to messages.
//!
//! Empty for now: the implementation moves here from `src/cli/commands/control/client.ts` and
//! `src/shared/core/control-endpoint.ts` together with the first worker command.

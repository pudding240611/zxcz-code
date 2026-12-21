import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";

// Agents inside a managed zxcz Code service inherit its home and launcher context; CI has neither.
for (const name of [
  "ZXCZ_HOME",
  "T3CODE_HOME",
  "ZXCZ_INSTALL_BIN_DIR",
  "T3CODE_INSTALL_BIN_DIR",
  SERVICE_UNIT_ENV,
  SERVICE_LAUNCHER_CONTEXT_ENV,
]) {
  delete process.env[name];
}

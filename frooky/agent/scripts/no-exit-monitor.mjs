// Preloaded into frida-test (`node --import`) when it attaches to an app of the iOS Simulator: there, Frida's exit
// monitor hooks `_exit` at NULL, as Frida doesn't resolve it through libSystem's nested re-exports, and the app crashes
// as soon as the agent loads (https://github.com/frida/frida/issues/3800). Without it, messages a test sends right
// before the app exits can get lost, which no test does.
import frida from "frida";

const attach = frida.Device.prototype.attach;
frida.Device.prototype.attach = function (target, options, cancellable) {
  return attach.call(this, target, { exitMonitor: false, ...options }, cancellable);
};

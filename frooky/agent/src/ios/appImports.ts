import type { NativeHook } from "../native/hook/nativeHook";
import type { Hook } from "../shared/hook/hook";
import { isInApp } from "./appBundle";
import type { ObjcHook } from "./objc/hook/objcHook";
import type { SwiftHook } from "./swift/hook/swiftHook";

const GRAFTED_SECTION = /\.__FRIDA_DATA\d*\./;
const GRAFTED_CODE_SECTION = /\.__FRIDA_TEXT\d*\./;

// The functions that the app's binaries prepared with gum-graft call through their imports.
class AppImports {
  private readonly addresses = new Set<string>();
  private readonly modules = new Set<string>();

  update(): void {
    for (const module of Process.enumerateModules()) {
      if (this.modules.has(module.path)) continue;
      this.modules.add(module.path);
      if (!isInApp(module.base) || !module.enumerateSections().some(({ id }) => GRAFTED_SECTION.test(id))) continue;
      for (const { address } of module.enumerateImports()) {
        if (address) this.addresses.add(address.strip().toString());
      }
    }
  }

  has(address: NativePointer): boolean {
    return this.addresses.has(address.strip().toString());
  }
}

// gum-graft replaces the first instruction of each function it prepares by a branch to one of its trampolines.
export function isPreparedByGumGraft(address: NativePointer): boolean {
  const instruction = address.readU32();
  if (instruction >>> 26 !== 0b000101) return false;
  const target = address.add(((instruction << 6) >> 6) * 4);
  const sections = Process.findModuleByAddress(address)?.enumerateSections() ?? [];
  return sections.some(
    ({ id, address: start, size }) => GRAFTED_CODE_SECTION.test(id) && target.compare(start) >= 0 && target.compare(start.add(size)) < 0,
  );
}

// Read when the agent loads: an import isn't listed any more once its function is hooked, also by a user script.
const appImports = Process.codeSigningPolicy === "required" ? new AppImports() : undefined;
appImports?.update();

// The hooks that can't record a call, although attaching them worked: without a jailbreak, Frida only sees the calls of a
// function of iOS that go through an import of the app.
export function unrecordableHooks(hooks: Hook[]): Hook[] {
  if (!appImports) return [];
  appImports.update();
  return hooks.filter((hook) => {
    if ((hook as ObjcHook).objcClass !== undefined) return false;
    const { address, allocatingAddress } = hook as NativeHook & SwiftHook;
    return ![address, allocatingAddress].some((entry) => entry && (isInApp(entry) || appImports.has(entry)));
  });
}

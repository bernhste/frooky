import { moduleRegistry } from "../gum/moduleRegistry";

// On a device, dyld names the app's binary without /private and its embedded frameworks with it.
function appBundleOf(path: string): string | undefined {
  return /^(?:\/private)?(\/.*?\.app\/)/.exec(path)?.[1];
}

// Whether the code is the app's own or that of a framework it embeds, and not a part of iOS.
export function isInApp(address: NativePointer): boolean {
  const module = moduleRegistry.findByAddress(address.strip());
  const bundle = module && appBundleOf(module.path);
  return bundle ? bundle === appBundleOf(Process.mainModule.path) : false;
}

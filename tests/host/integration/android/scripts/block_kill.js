const kill = Process.getModuleByName("libc.so").getExportByName("kill");
Interceptor.replace(kill, new NativeCallback(() => 0, "int", ["int", "int"]));

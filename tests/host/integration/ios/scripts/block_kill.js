const kill = Module.getGlobalExportByName("kill");
Interceptor.replace(kill, new NativeCallback(() => 0, "int", ["int", "int"]));

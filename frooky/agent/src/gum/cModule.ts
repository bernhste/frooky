// Where code signing is required (an iPhone without a jailbreak), `new CModule()` ends the app instead of throwing.
export function cModuleUnavailableReason(policy: CodeSigningPolicy = Process.codeSigningPolicy): string | undefined {
  return policy === "required" ? "code signing is required, where C code can't be compiled" : undefined;
}

export function compileCModule(source: string, symbols?: CSymbols): CModule {
  const reason = cModuleUnavailableReason();
  if (reason !== undefined) throw new Error(reason);
  return new CModule(source, symbols);
}

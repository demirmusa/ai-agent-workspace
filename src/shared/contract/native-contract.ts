import data from './native-contract.json' with { type: 'json' };

/**
 * Plain data the TypeScript code and the Rust binary (`rust/`) share: transfer limits, header and variable names, ports,
 * timeouts, the UI server's tables. `native-contract.json` is its only owner; the Rust crate `aiws-contract` turns it
 * into constants at build time. The modules that own a concept (run-transfer-protocol.ts, control-endpoint.ts,
 * http/request.ts and others) keep exporting their names and read the values from here, so no value has a second copy.
 */
type DeepReadonly<T> = T extends readonly (infer Item)[] ? readonly DeepReadonly<Item>[] : T extends object ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> } : T;
type Contract = Omit<typeof data, 'nativeCommands'> & {
  /** The `aiws` command paths the Rust binary implements, such as `control ask`; `aiws __native-commands` prints the same list. */
  nativeCommands: string[];
};

export const NATIVE_CONTRACT: DeepReadonly<Contract> = data;

export type Brand<T, B extends string> = T & { readonly __brand: B }
export type ThreadId = Brand<string, 'ThreadId'>
export type RequestId = Brand<string, 'RequestId'>
export type ModelId = Brand<string, 'ModelId'>
export type Provider = 'claude' | 'codex' | 'gemini'

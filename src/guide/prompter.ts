import * as clack from "@clack/prompts";

export interface Option<T> {
  value: T;
  label: string;
  hint?: string;
}

/** The questions the guided flow can ask. Tests supply their own answers through it. */
export interface Prompter {
  note(text: string, title: string): void;
  info(text: string): void;
  multiselect<T>(message: string, options: Option<T>[], ticked: T[]): Promise<T[]>;
  select<T>(message: string, options: Option<T>[]): Promise<T>;
  text(message: string, check: (value: string) => string | undefined, placeholder?: string): Promise<string>;
}

/** Thrown when the user presses Ctrl-C or Escape. Nothing has been saved at that point. */
export class Cancelled extends Error {}

function given<T>(value: T | symbol): T {
  if (clack.isCancel(value)) throw new Cancelled();
  return value as T;
}

export const confirm = async (message: string) => given<boolean>(await clack.confirm({ message, initialValue: false }));
/** Typed text is hidden. */
export const askSecret = async (name: string) => given<string>(await clack.password({ message: `Value for ${name}`, validate: (value) => (value ? undefined : "It needs a value.") }));

export const terminal: Prompter = {
  note: (text, title) => clack.note(text, title),
  info: (text) => clack.log.info(text),
  multiselect: async (message, options, ticked) => given(await clack.multiselect({ message, options: options as any, initialValues: ticked, required: false })) as any,
  select: async (message, options) => given(await clack.select({ message, options: options as any })) as any,
  text: async (message, check, placeholder) => given<string>(await clack.text({ message, placeholder, validate: (value) => check((value ?? "").trim()) })).trim(),
};

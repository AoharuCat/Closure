declare module '*?raw' {
  const source: string;
  export default source;
}

// Vite handles side-effect stylesheet imports; TypeScript 7 checks their modules.
declare module '*.css' {}

interface ImportMeta {
  glob<T = unknown>(
    pattern: string,
    options: { eager: true; import?: string; query?: string },
  ): Record<string, T>;
  glob<T = string>(
    pattern: string,
    options?: {
      eager?: false;
      import?: string;
      query?: string;
    },
  ): Record<string, () => Promise<T>>;
}

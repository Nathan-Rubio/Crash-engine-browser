// Vite's ?worker&url imports: the URL of the bundled script (used for the audio worklet).
declare module "*?worker&url" {
  const url: string;
  export default url;
}

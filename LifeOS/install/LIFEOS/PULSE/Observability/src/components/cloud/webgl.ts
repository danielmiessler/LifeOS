// Whether a browser can draw the WebGL cloud, and the context it draws with (Pulse ISA F67: a browser that refuses WebGL
// sees the still picture, never an error box). Three.js (r163 and later) draws only on WebGL2, so WebGL1 counts as none.
// Pure over the canvas it is given, so tests/cloud-webgl.test.ts checks it with stand-in canvases.

/** The part of a canvas this file touches. */
export interface GlCanvas { getContext(kind: "webgl2", attrs?: WebGLContextAttributes): WebGL2RenderingContext | null }

/**
 * A WebGL2 context on `canvas`, or null when the browser refuses one (no WebGL2, a GPU that is busy or blocked, a
 * getContext that throws). Opening the context here, before Three sees the canvas, means a refusal is a quiet null
 * rather than the console errors Three's own constructor logs on its way to throwing.
 */
export function openWebGL(canvas: GlCanvas, attrs?: WebGLContextAttributes): WebGL2RenderingContext | null {
  try {
    return canvas.getContext("webgl2", attrs) ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether this browser can start the cloud: a WebGL2 context opens on a scratch canvas. The probe's context is released
 * at once (WEBGL_lose_context), so it never holds one of the browser's few live contexts while the cloud asks for its own.
 */
export function probeWebGL(makeCanvas: () => GlCanvas = () => document.createElement("canvas")): boolean {
  let gl: WebGL2RenderingContext | null = null;
  try {
    gl = openWebGL(makeCanvas());
  } catch {
    return false;
  }
  if (!gl) return false;
  try {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    // a context that cannot be released is still a context that opened
  }
  return true;
}

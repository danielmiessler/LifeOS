// d3-force-3d ships no types. It mirrors d3-force's API with a numDimensions
// argument; the Cortex cloud uses forceSimulation, forceLink, forceManyBody and
// forceX/Y/Z only.
declare module "d3-force-3d" {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Any = any;
  export function forceSimulation(nodes?: Any[], numDimensions?: number): Any;
  export function forceLink(links?: Any[]): Any;
  export function forceManyBody(): Any;
  export function forceX(x?: number | ((d: Any) => number)): Any;
  export function forceY(y?: number | ((d: Any) => number)): Any;
  export function forceZ(z?: number | ((d: Any) => number)): Any;
  export function forceCenter(x?: number, y?: number, z?: number): Any;
}

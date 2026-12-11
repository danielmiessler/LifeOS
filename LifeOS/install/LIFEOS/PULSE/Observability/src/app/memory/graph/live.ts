// The Cortex live bus is the shared graph cloud bus (Pulse ISA F13 moved it to
// src/components/cloud so /atlas draws with the same cloud); this name stays for Cortex.
export * from "../../../components/cloud/live";
export type { CloudBus as CortexBus } from "../../../components/cloud/live";

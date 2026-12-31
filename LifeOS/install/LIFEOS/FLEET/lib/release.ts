/** The principal's reply that releases off-limits paths for one unit: `allow off-limits <path>, <path> for owner/name#N`. */
export const RELEASE_GRAMMAR = /^allow off-limits (.+?) for ([\w-]+\/[\w.-]+#[1-9]\d*)[.!]?$/i;

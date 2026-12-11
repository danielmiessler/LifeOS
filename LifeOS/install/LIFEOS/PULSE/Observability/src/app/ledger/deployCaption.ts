// The caption under the deploy ring. With deploys it counts the ones that went through; with none recorded it says so
// ("— deploys ok" read like a result with a missing number); before the answer arrives it says it is reading.

export function deployCaption(deploys: number, loaded = true): string {
  if (!loaded) return "reading deploys";
  return deploys > 0 ? "deploys ok" : "no deploys yet";
}

export function packedResults(packOutput) {
  const parsed = JSON.parse(packOutput);
  if (Array.isArray(parsed)) return parsed;
  if (parsed?.filename) return [parsed];
  return Object.values(parsed).filter((value) => value?.filename);
}

export function selectPackedResult(packOutput) {
  return packedResults(packOutput)[0];
}

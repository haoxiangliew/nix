export function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

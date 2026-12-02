/** Resuelve también campos que aparecen después de abrir el formulario. */
export function fieldValues(
  fields: { name: string; type?: string; value?: unknown }[],
  entered: Record<string, any>,
  initial: Record<string, unknown> = {},
): Record<string, any> {
  const values = { ...entered };
  for (const field of fields) {
    values[field.name] ??=
      initial[field.name] ??
      field.value ??
      (field.type === 'multiselect' ? [] : field.type === 'checkbox' ? false : '');
  }
  return values;
}

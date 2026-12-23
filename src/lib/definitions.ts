import definitions from '../../content/data/definitions.json';

export { definitions };

export function definition(lang: string): string {
  return Object.hasOwn(definitions, lang) ? definitions[lang as keyof typeof definitions] : definitions.en;
}

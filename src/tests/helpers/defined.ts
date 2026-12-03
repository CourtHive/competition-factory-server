import { drawDefinitionConstants } from 'tods-competition-factory';

// constants and types
import type { ItemStructure, Structure } from 'tods-competition-factory';

/**
 * The value a fixture is expected to have produced. Throws, failing the test, when it is null or undefined, so a
 * spec reads optional record fields without asserting them away.
 */
export function defined<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be defined`);
  return value;
}

/**
 * A structure the fixture is expected to have produced as an item (one holding matchUps and position assignments).
 * Throws, failing the test, when it is absent or is a container, so a spec reads `matchUps` on the narrowed type.
 */
export function itemStructure(structure: Structure | null | undefined, what = 'structure'): ItemStructure {
  const value = defined(structure, what);
  if (value.structureType === drawDefinitionConstants.CONTAINER) throw new Error(`expected ${what} to hold matchUps`);
  return value;
}

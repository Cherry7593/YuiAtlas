import type { BiomeColors } from '../resources/biomes';

export const LAVA_RGB = 0xd96415;

// Tangents (x,z), (x,y), (z,y): outward-facing winding for down/up, north/south, west/east.
const CCW = [0, 1, 2, 3], CW = [0, 3, 2, 1];
export const RECT_ORDER = [CCW, CW, CW, CCW, CCW, CW];

export function tintColor(kind: number, rgb: number, c: BiomeColors | undefined): number {
  switch (kind) {
    case 1:
      return c ? c.grass : 0x91bd59;
    case 2:
      return c ? c.foliage : 0x77ab2f;
    case 3:
      return c ? c.dryFoliage : 0xa0a069;
    case 4:
      return c ? c.water : 0x3f76e4;
    case 5:
      return rgb & 0xffffff;
    default:
      return 0xffffff;
  }
}

import { SinotimerEnergyPlatform } from './src/platform.js';
import { PLATFORM_NAME } from './src/settings.js';

/** @param {import('homebridge').API} api */
export default (api) => {
  api.registerPlatform(PLATFORM_NAME, SinotimerEnergyPlatform);
};

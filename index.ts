import type { API } from 'homebridge';

import { SinotimerEnergyPlatform } from './src/platform.js';
import { PLATFORM_NAME } from './src/settings.js';

export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, SinotimerEnergyPlatform);
};

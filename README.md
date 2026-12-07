# homebridge-sinotimer-energy

Puts a **SINOTIMER SVP-688W** Wi‑Fi breaker / energy protector into Apple Home **over Matter**, so its live power and energy show up in the Home app's **Energy** view. Control is local (Tuya protocol 3.5 on your LAN). The Tuya cloud is not used.

What Apple Home gets, per breaker:

| Matter cluster | From the breaker |
|---|---|
| On/Off (On/Off Plug-in Unit) | DP 16, switch (on/off from Home, Siri, automations) |
| Electrical Power Measurement | DP 6 `phase_a`: voltage, current, active power |
| Electrical Energy Measurement, cumulative | DP 1 `total_forward_energy` (0.01 kWh), never goes down |
| Electrical Energy Measurement, periodic | power integrated per minute, which Apple uses to attribute energy to the device |
| Temperature (optional) | DP 47, the breaker's internal temperature |
| Voltage / current / power sensors (optional) | DP 6 `phase_a` again, as stand-in sensors (see `exposeReadings`) |

Leakage current (DP 15) and the fault bitmap (DP 9) go to the Homebridge log. Matter has no cluster for them.

## Why Matter, and why this plugin

Apple Home (iOS/tvOS 27 and later) reads energy from Matter 1.3's Electrical Power/Energy Measurement clusters. It never showed the Eve‑style HomeKit characteristics that older plugins use; those appear in the Eve app only. Homebridge 2.2 added these clusters to its plugin API, so a Homebridge plugin can now feed the Energy view.

Existing plugins, checked in December 2026:

- `homebridge-tuya-easy` publishes Tuya plugs over Matter with energy, but it reads the plug codes `cur_power`, `cur_voltage` and `add_ele`. This breaker reports through the raw `phase_a` bytes and `total_forward_energy` instead, so the breaker would show up without energy.
- `homebridge-tuya-matter`, `@homebridge-plugins/homebridge-tuya`, `homebridge-tuya-plus` and the Tuya Matterbridge plugins don't decode `phase_a` for `dlq` breakers.
- The `@petro-kushchak/homebridge-tuya-*-eve` plugins use Eve characteristics, which the Home app doesn't show.

## Requirements

- Homebridge **2.5.1 or later**, Node.js 22.12+, 24 or 26 (what Homebridge 2.5.1 itself needs). Earlier 2.x releases drop the cached breakers, with their energy totals, at every restart.
- An Apple home hub (Apple TV or HomePod) and iPhone on **iOS/tvOS 27+**. Watts show on the accessory tile, and energy feeds the home total. Per the author of `homebridge-shelly-matter`, Apple lists *bridged* accessories one by one under Energy › Power only from iOS 27.3.
- The breaker's **device id**, **local key** and a **fixed IP** (set a DHCP reservation in your router).

### Getting the id and local key

Use either:

- `npx @tuyapi/cli wizard`, or
- `pip install tinytuya && python -m tinytuya wizard`

Both need a free Tuya IoT developer project linked to your Smart Life / Tuya app account. The key changes if you remove the breaker from the app and pair it again.

Check the values before configuring Homebridge (close the Smart Life app first, since the breaker accepts few local connections). Run this from the plugin's folder (`node_modules/homebridge-sinotimer-energy`), or from a checkout after `npm run build`:

```sh
node dist/tools/probe.js --id bfxxxxxxxxxxxxxxxxxx --key xxxxxxxxxxxxxxxx --ip 192.168.1.50 --seconds 30
```

It prints voltage, current, power and the total, and tells you which power unit the firmware uses.

## Install

Copy `homebridge-sinotimer-energy-0.2.0.tgz` to the Homebridge machine, then:

- **Homebridge apt package / Raspberry Pi image** (Homebridge UI › Terminal):
  `npm --prefix /var/lib/homebridge install ~/homebridge-sinotimer-energy-0.2.0.tgz`
- **Docker** (`homebridge/homebridge`): `npm --prefix /homebridge install /homebridge/homebridge-sinotimer-energy-0.2.0.tgz`
- **Global npm install**: `sudo npm install -g ./homebridge-sinotimer-energy-0.2.0.tgz`

Restart Homebridge afterwards.

## Configure

The plugin is Matter-only, so **run it as a child bridge with Matter on**. In Homebridge UI › Plugins › Sinotimer Energy › *Child Bridge Config*, enable the child bridge and Matter (HAP can stay off: the plugin publishes nothing over HAP). Then pair that child bridge's **Matter** code in the Home app (*Add Accessory › More options*).

```json
{
  "platform": "SinotimerEnergy",
  "devices": [
    {
      "name": "Tablou",
      "id": "bfxxxxxxxxxxxxxxxxxx",
      "key": "xxxxxxxxxxxxxxxx",
      "ip": "192.168.1.50",
      "protocolVersion": "3.5",
      "allowTurnOff": true,
      "exposeTemperature": false,
      "exposeReadings": false
    }
  ],
  "_bridge": {
    "username": "0E:A1:B2:C3:D4:E5",
    "port": 51830,
    "hap": { "enabled": false },
    "matter": { "port": 5541 }
  }
}
```

| Option | Default | |
|---|---|---|
| `name`, `id`, `key`, `ip` | (required) | |
| `protocolVersion` | `3.5` | The SVP-688W uses 3.5. |
| `allowTurnOff` | `true` | Set `false` if the breaker feeds the router or the Homebridge host: a scene or "turn everything off" would cut their power. Turning on still works. |
| `exposeTemperature` | `false` | Adds a temperature sensor for the breaker's internal temperature. |
| `exposeReadings` | `false` | Apple Home sends voltage and current over Matter but shows neither, so this adds three stand-in sensors: **Voltage (V)** is a light sensor (1 lux = 1 V), **Current (A)** and **Power (kW)** are temperature sensors (1° = 1 A or 1 kW, kept within 0–100). Home treats them as real light and temperature readings, so put them in a room of their own and leave them out of climate automations. If your iPhone uses Fahrenheit, Home converts the degrees. |
| `pollInterval` | `10` | Seconds between full status reads (the breaker also pushes changes). |
| `powerScale` | `auto` | Watts per unit of the power field in `phase_a`. The SVP-688W data model says 0.1 W. With `auto` the plugin checks it against voltage × current under load and corrects it once, logging a warning. |
| `energyScale` | `0.01` | kWh per unit of DP 1. |
| `dps` | SVP-688W map | `{ "switch": 16, "phase": 6, "energy": 1, "temperature": 47, "leakage": 15, "fault": 9 }`. Override these for other Tuya `dlq` breakers. |

## Notes

- **One local connection.** Tuya devices accept only one or a few local connections. Don't point Home Assistant, LocalTuya or another plugin at the same breaker.
- **Energy total.** The cumulative value is the breaker's own counter. If the counter is cleared in the Tuya app (it has to stay lower for 3 readings over 2 minutes), the old total is carried over, so Apple's history never goes backwards. The counters are saved with the accessory and survive restarts.
- **Offline.** If the breaker is unreachable, power readings become "no measurement" (`null`), and the plugin reconnects with backoff (5 s up to 60 s).
- Apple Home shows live watts only on outlet-type accessories, so the breaker appears as an outlet. You can change its icon with *Show As* in the Home app.

## Development

The plugin is written in TypeScript (`index.ts`, `src/`, `tools/`) and compiled to `dist/`, which is what Homebridge loads and what the package ships.

```sh
npm install
npm run typecheck              # tsc over the sources and the tests
npm run build                  # compile to dist/ (also runs on npm pack)
npm test                       # unit tests, plus the Tuya link against a fake breaker
npx tsx test/e2e/fakeBreaker.ts 6668 0123456789abcdef   # a fake SVP-688W speaking Tuya 3.5
```

The fake breaker does the real 3.5 handshake (session key negotiation, AES‑GCM frames), so you can run Homebridge against it.

Pull requests run the same type-check, build and tests on Node 22, 24 and 26. The PR title must follow Conventional Commits (`feat: …`, `fix(area): …`).

Datapoint map from ConectLab EB104 (UNSTPB), which documents the SVP-688W (product `ykbbn1x28mqhkxmi`, category `dlq`) running locally. The Matter API patterns follow `homebridge-shelly-matter`.

MIT licensed.

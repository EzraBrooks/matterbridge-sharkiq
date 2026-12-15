// Static Matter configuration for a Shark vacuum: the run modes, clean modes
// and operational states it advertises. Fixed at endpoint construction.

import type { CleanType, PowerMode } from '../shark/readers.js'

import { RvcCleanMode, RvcOperationalState, RvcRunMode } from 'matterbridge/matter/clusters'

import { PowerModes } from '../shark/properties.js'

export const RUN_MODE = { idle: 1, cleaning: 2 } as const

export const RUN_MODES: RvcRunMode.ModeOption[] = [
  {
    label: 'Idle',
    mode: RUN_MODE.idle,
    modeTags: [
      { value: RvcRunMode.ModeTag.Idle },
    ],
  },
  {
    label: 'Cleaning',
    mode: RUN_MODE.cleaning,
    modeTags: [
      { value: RvcRunMode.ModeTag.Cleaning },
    ],
  },
]

/**
 * Suction levels as clean modes. Mode ids are our own (non-zero, stable); the
 * mapping to Shark `Power_Mode` values is explicit.
 *
 * Every mode carries the Vacuum tag (matter.js refuses to start the endpoint
 * unless at least one does) AND a descriptive tag: Apple Home names modes from
 * the standard tags and drops a mode tagged only `Vacuum` from its picker
 * (both found upstream in homebridge-sharkiq, #88).
 */
export const CLEAN_MODES: ReadonlyArray<{ option: RvcCleanMode.ModeOption, power: PowerMode }> = [
  {
    option: {
      label: 'Eco',
      mode: 1,
      modeTags: [
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.LowEnergy },
      ],
    },
    power: PowerModes.ECO,
  },
  {
    option: {
      label: 'Normal',
      mode: 2,
      modeTags: [
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Auto },
      ],
    },
    power: PowerModes.NORMAL,
  },
  {
    option: {
      label: 'Max',
      mode: 3,
      modeTags: [
        { value: RvcCleanMode.ModeTag.Vacuum },
        { value: RvcCleanMode.ModeTag.Max },
      ],
    },
    power: PowerModes.MAX,
  },
]

export const DEFAULT_CLEAN_MODE = 2

/** Extra clean modes on mop-capable models. Applied when the next clean starts. */
export const MOP_CLEAN_MODE = { mop: 4, vacuumAndMop: 5 } as const

export const MOP_CLEAN_MODES: RvcCleanMode.ModeOption[] = [
  {
    label: 'Mop',
    mode: MOP_CLEAN_MODE.mop,
    modeTags: [
      { value: RvcCleanMode.ModeTag.Mop },
    ],
  },
  {
    // Shark vacuums the area first and then mops it, which Matter's
    // VacuumThenMop tag describes exactly. Apple Home, however, groups clean
    // modes by tag set and only offers [Vacuum, Mop] as a selectable
    // "Vacuum & Mop"; with VacuumThenMop in the set, the entry shows but
    // can't be chosen (same as matterbridge-roomba). So: Apple-compatible
    // tags, and the accurate label for controllers that display labels.
    label: 'Vacuum then Mop',
    mode: MOP_CLEAN_MODE.vacuumAndMop,
    modeTags: [
      { value: RvcCleanMode.ModeTag.Vacuum },
      { value: RvcCleanMode.ModeTag.Mop },
    ],
  },
]

export function supportedCleanModes(mopCapable: boolean): RvcCleanMode.ModeOption[] {
  const vacuum = CLEAN_MODES.map(m => m.option)
  return mopCapable
    ? [
        ...vacuum,
        ...MOP_CLEAN_MODES,
      ]
    : vacuum
}

/** The Shark clean type a clean mode asks for: `wet` mops, `deep` vacuums then mops. */
export function cleanTypeForMode(mode: number | undefined): CleanType {
  switch (mode) {
    case MOP_CLEAN_MODE.mop: return 'wet'
    case MOP_CLEAN_MODE.vacuumAndMop: return 'deep'
    default: return 'dry'
  }
}

export function cleanModeForPower(power: PowerMode | undefined): number | undefined {
  return CLEAN_MODES.find(m => m.power === power)?.option.mode
}

export function powerForCleanMode(mode: number): PowerMode | undefined {
  return CLEAN_MODES.find(m => m.option.mode === mode)?.power
}

/**
 * Advertised operational states, ids only: labels on standard ids make
 * matter.js reject the whole registration (upstream #83), and Error must be
 * listed (upstream #79). EmptyingDustBin and CleaningMop are Matter 1.4
 * states for self-emptying and pad-washing docks.
 */
export const OPERATIONAL_STATES: RvcOperationalState.OperationalStateStruct[] = [
  RvcOperationalState.OperationalState.Stopped,
  RvcOperationalState.OperationalState.Running,
  RvcOperationalState.OperationalState.Paused,
  RvcOperationalState.OperationalState.Error,
  RvcOperationalState.OperationalState.SeekingCharger,
  RvcOperationalState.OperationalState.Charging,
  RvcOperationalState.OperationalState.Docked,
  RvcOperationalState.OperationalState.EmptyingDustBin,
  RvcOperationalState.OperationalState.CleaningMop,
].map(operationalStateId => ({ operationalStateId }))

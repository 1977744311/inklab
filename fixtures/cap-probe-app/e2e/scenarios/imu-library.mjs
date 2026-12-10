export default {
  id: 'imu-library',
  title: 'lab.imu: project trace library',
  summary: 'List, load, cut and play a project trace by "name#segment"; unknown names and segments fail with a message.',
  build({ lab }) {
    const failure = async promise => {
      try { await promise; return ''; } catch (error) { return error.message; }
    };
    const equals = (actual, expected, what) => (
      JSON.stringify(actual) === JSON.stringify(expected) || `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
    return [
      { expect: () => equals(lab.imu.list(), ['guided'], 'trace list'), label: 'Project trace is listed' },
      {
        expect: async () => equals((await lab.imu.load('guided#nod')).name, 'guided', 'load by reference'),
        label: 'A reference with a segment loads the whole trace',
      },
      {
        expect: async () => {
          const { id, from, to, expect } = await lab.imu.segment('guided#nod');
          return equals({ id, from, to, expect }, { id: 'nod', from: 20, to: 60, expect: { nod: 1 } }, 'segment');
        },
        label: 'Segment carries its range and annotation',
      },
      {
        expect: async () => {
          const { durationMs, sensors } = await lab.imu.play('guided#nod');
          return equals({ durationMs, samples: sensors.absoluteOrientation.samples }, { durationMs: 40, samples: 3 }, 'play segment');
        },
        label: 'Playing "name#segment" plays only that segment',
      },
      {
        expect: async () => {
          const { durationMs, sensors } = await lab.imu.play('guided', { segment: 'nod' });
          return equals({ durationMs, samples: sensors.absoluteOrientation.samples }, { durationMs: 40, samples: 3 }, 'segment option');
        },
        label: 'The segment can also be passed as an option',
      },
      {
        expect: async () => {
          const { durationMs, sensors } = await lab.imu.play('guided', { from: 0, to: 50 });
          return equals({ durationMs, samples: sensors.absoluteOrientation.samples }, { durationMs: 50, samples: 3 }, 'time slice');
        },
        label: 'Playing a time slice',
      },
      {
        expect: async () => equals((await lab.imu.play('guided')).durationMs, 100, 'whole trace'),
        label: 'Playing the bare name plays the whole trace',
      },
      {
        expect: async () => {
          const message = await failure(lab.imu.load('nope'));
          return (/nope\.json/.test(message) && /guided/.test(message)) || `unknown trace message: ${message || '(no error)'}`;
        },
        label: 'An unknown trace names the file it looked for and the traces that exist',
      },
      {
        expect: async () => {
          const message = await failure(lab.imu.segment('guided#zzz'));
          return /zzz/.test(message) || `unknown segment message: ${message || '(no error)'}`;
        },
        label: 'An unknown segment is an error',
      },
      {
        expect: async () => equals((await lab.imu.segment('  guided#nod ')).id, 'nod', 'padded reference'),
        label: 'Whitespace around a reference is ignored',
      },
    ];
  },
};

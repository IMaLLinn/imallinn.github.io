const preference = 'jude-sound';
let enabled = false;
try { enabled = localStorage.getItem(preference) === 'on'; } catch {}

const tones = {
  tap: { from: 590, to: 380, duration: .06 },
  push: { from: 310, to: 175, duration: .085 },
  like: { from: 480, to: 760, duration: .11 },
};
let audio: { context: AudioContext; output: GainNode } | undefined;

export function playSound(kind: keyof typeof tones = 'tap') {
  if (!enabled || typeof AudioContext === 'undefined') return;
  if (!audio) {
    const context = new AudioContext();
    const output = context.createGain();
    output.gain.value = .045;
    output.connect(context.destination);
    audio = { context, output };
  }
  const { context, output } = audio;

  function play() {
    if (!enabled) return;
    const { from, to, duration } = tones[kind];
    const start = context.currentTime;
    const oscillator = context.createOscillator();
    const envelope = context.createGain();
    oscillator.frequency.setValueAtTime(from, start);
    oscillator.frequency.exponentialRampToValueAtTime(to, start + duration);
    envelope.gain.setValueAtTime(.001, start);
    envelope.gain.exponentialRampToValueAtTime(1, start + .009);
    envelope.gain.exponentialRampToValueAtTime(.001, start + duration);
    oscillator.connect(envelope).connect(output);
    oscillator.start(start);
    oscillator.stop(start + duration);
  }

  if (context.state === 'running') play();
  else void context.resume().then(play).catch(() => {});
}

export function bindSoundToggle(button: HTMLButtonElement, signal: AbortSignal) {
  function update() {
    button.setAttribute('aria-pressed', String(enabled));
    button.title = enabled ? '静音' : '开启音效';
  }

  update();
  button.addEventListener('click', () => {
    enabled = !enabled;
    try { localStorage.setItem(preference, enabled ? 'on' : 'off'); } catch {}
    if (audio) audio.output.gain.value = enabled ? .045 : 0;
    update();
    if (enabled) playSound();
  }, { signal });
}

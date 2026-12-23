# Squelch and Noise Blanker

**Squelch** and **Noise Blk.** in the Filters panel open separate settings panels. Both features are off by default. When enabled, they process both playback channels and preserve the balance set by **L/R Pan**. The browser remembers the enabled states and control settings after a reload. **FM Monitor** starts off each time.

Close either settings panel to return to the meter and keep the current processing settings in effect.

| Control | Modes | What it does |
| --- | --- | --- |
| Voice Squelch | AM, SAM, USB, LSB | Turns down playback when the decoded audio falls below the selected detector threshold. |
| FM Squelch | FM | Mutes playback based on the received signal's passband SNR. |
| Noise Blanker | AM, SAM, USB, LSB | Repairs short clicks and pops in the decoded audio. |

## Voice Squelch

In AM, SAM, USB, or LSB, open **Squelch**, press **On**, and select a mode. **HYBRID** combines audio SNR and voice cues. **VOICE** uses how the energy is spread across audio frequencies and how that pattern changes over time. **SNR** uses the estimated audio level above the learned noise floor. The detector learns that floor from the audio while the gate is closed. Give it about a second of channel noise to calibrate.

- **Threshold** sets how much evidence is needed to open the gate. Higher values require a stronger detector score.
- **Hang** keeps the gate open through short pauses. **Mute** sets attenuation when closed. **Look-ahead** delays playback so the detector has time to open on the start of a word.
- **Reject tone** and **Reject impulse** keep steady tones and sharp clicks from opening the voice gate. **Noise Blk.** repairs clicks in the audio itself.

The voice detector uses a mono mix for its decision. The left and right playback samples stay separate and receive the same gain change.

## FM Squelch

In FM mode, open **Squelch** and press **On**. **Threshold** starts at 8 dB SNR. Once open, the gate closes when SNR remains more than 2 dB below the setting for about 180 ms. The status line shows the gate state and live SNR. The SNR comes from receiver status and reflects the signal and noise within the selected RF passband, so the response also depends on how often the server sends status. Playback passes through when fresh status is unavailable.

Check **Monitor** to temporarily bypass the browser gate and uncheck it to resume squelch at the same threshold. Any muting already applied by `radiod` still applies.

## Noise Blanker

Open **Noise Blk.**, press **On**, and raise **Sensitivity** until short pops ease. The detector looks for rapid changes that also peak well above the recent audio level. It buffers a few milliseconds so it can bridge a short impulse using the neighboring samples in each channel. Reduce sensitivity if the repair makes speech sound rough. The panel counts the impulses repaired since NB was enabled or the receiver mode changed.

With NB and Voice Squelch both enabled, NB repairs the audio before Voice Squelch analyzes it. SQ then applies the same gain to both repaired channels.

## Why it runs in the browser

The SQ and NB controls operate on each listener's decoded playback, so adjusting them leaves other connections to the same `radiod` receiver unaffected. The recording path and spectrum/waterfall use data upstream of this processing. To skip muted periods in a recording, check **Pause Record when Squelched** in **Advanced Controls → Receiver settings**. It follows the Voice or FM Squelch gate, including FM Monitor, and continues in the same file when the gate opens.

Earlier processing in `radiod` could be more effective. A receiver-side blanker can intercept an impulse before narrow filters spread it into ringing, and a receiver-side squelch can use demodulator measurements before the audio is encoded. Browser-side processing gives each listener independent control on the shared receiver.

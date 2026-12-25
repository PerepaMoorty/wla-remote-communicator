"""Makes voice notes like WhatsApp's (Ogg/Opus, 16 kHz, mono) with the Windows voices.
stdin: [{"path", "text", "voice", "rate", "noise"}]; noise is how loud the speech is above traffic-like noise, in decibels.
"""
import json
import subprocess
import sys

import av
import numpy

SPEAK = """
[Console]::InputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, Sixteen, Mono
foreach ($note in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
  $speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $speaker.SelectVoice("Microsoft $($note.voice) Desktop"); $speaker.Rate = $note.rate
  $speaker.SetOutputToWaveFile("$($note.path).wav", $format); $speaker.Speak($note.text); $speaker.Dispose()
}
"""
notes = json.load(sys.stdin)
subprocess.run(["powershell.exe", "-NoProfile", "-Command", SPEAK], input=json.dumps(notes), text=True, check=True)

random = numpy.random.default_rng(1)
for note in notes:
    with av.open(note["path"] + ".wav") as source:
        # No text gives no sound: five seconds of silence, or of noise alone
        frames = [frame.to_ndarray()[0] for frame in source.decode(audio=0)] or [numpy.zeros(80000)]
    speech = numpy.concatenate(frames).astype("float32")
    if note.get("noise") is not None:
        # Louder at low frequencies, and rising and falling like passing cars
        spectrum = numpy.fft.rfft(random.normal(size=len(speech)))
        noise = numpy.fft.irfft(spectrum / numpy.sqrt(numpy.arange(len(spectrum)) + 50), len(speech))
        noise *= 1 + 0.5 * numpy.sin(numpy.arange(len(speech)) / 16000 * 2)
        loudness = numpy.sqrt((speech**2).mean() / (noise**2).mean()) if speech.any() else 1000 / noise.std()
        speech = speech + noise * loudness * 10 ** (-note["noise"] / 20)
    frame = av.AudioFrame.from_ndarray(speech.clip(-32768, 32767).astype("int16")[None], format="s16", layout="mono")
    frame.sample_rate = 16000
    with av.open(note["path"], "w", format="ogg") as target:
        stream = target.add_stream("libopus", rate=16000, layout="mono", bit_rate=16000)
        for packet in [*stream.encode(frame), *stream.encode(None)]:
            target.mux(packet)

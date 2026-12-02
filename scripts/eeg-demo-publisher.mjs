// Standalone synthetic-EEG publisher -> demo/HF-EEG (never mp50/*, so the worker
// never records it). Run while capturing screenshots, Ctrl-C to stop.
// DEV STACK ONLY (WOR-1096): this publishes over the MQTT websocket, which the
// production broker on .212 (vscc.lan) refuses since WOR-1092 (/mqtt is
// subscribe-only there, the publish is silently dropped). Run it against a local
// dev stack (vscc-mqtt-server docker-compose.yml, open broker on :8083) and point
// the dashboard at that same broker. Override with BROKER=ws://<dev-host>:8083/mqtt.
import mqtt from 'mqtt';
const BROKER = process.env.BROKER || 'ws://localhost:8083/mqtt';
const TOPIC = 'demo/HF-EEG';
const eeg = (t) =>
  +(18*Math.sin(2*Math.PI*2*t) + 8*Math.sin(2*Math.PI*6*t) +
    12*Math.sin(2*Math.PI*10*t) + 5*Math.sin(2*Math.PI*20*t) +
    (Math.random()-0.5)*8).toFixed(2);
const client = mqtt.connect(BROKER, { connectTimeout: 8000 });
client.on('connect', () => {
  console.log('publishing synthetic EEG ->', TOPIC);
  setInterval(() => {
    const now = Date.now() / 1000;
    for (let i = 0; i < 6; i++) {
      const t = now + i * 0.008;
      client.publish(TOPIC, JSON.stringify({
        time: t, physio_id: 'NOM_EEG_ELEC_POTL_CRTX', value: eeg(t), device_id: 'demo',
      }));
    }
  }, 48);
});
client.on('error', (e) => console.error('mqtt error', e.message));

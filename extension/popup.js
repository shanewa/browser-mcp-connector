const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage({ target: 'bmc-background', ...message });

const LABELS = {
  connected: 'Connected to bridge',
  connecting: 'Connecting…',
  disconnected: 'Bridge not reachable',
  disabled: 'Disabled'
};

function render(state) {
  $('dot').className = `dot ${state.status}`;
  $('statusText').textContent = LABELS[state.status] || state.status;
  $('enabled').checked = state.enabled;
  if (document.activeElement !== $('url')) $('url').value = state.serverUrl;
}

async function refresh() {
  render(await send({ type: 'status' }));
}

$('enabled').addEventListener('change', async (e) => {
  render(await send({ type: 'settings', values: { enabled: e.target.checked } }));
  setTimeout(refresh, 600);
});

$('save').addEventListener('click', async () => {
  const value = $('url').value.trim();
  if (!/^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i.test(value)) {
    $('msg').textContent = 'Only local addresses are allowed (ws://127.0.0.1:PORT).';
    $('msg').className = 'hint err';
    return;
  }
  $('msg').className = 'hint';
  $('msg').textContent = 'Saved.';
  render(await send({ type: 'settings', values: { serverUrl: value } }));
  setTimeout(refresh, 600);
});

$('reconnect').addEventListener('click', async () => {
  await send({ type: 'reconnect' });
  setTimeout(refresh, 600);
});

$('pick').addEventListener('click', async () => {
  const res = await send({ type: 'pick' });
  if (res.ok) {
    window.close();
  } else {
    $('msg').textContent = res.error;
    $('msg').className = 'hint err';
  }
});

refresh();
setInterval(refresh, 1500);

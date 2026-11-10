const api = globalThis.browser ?? chrome;
api.storage.local.get(['link', 'relay']).then(({ link, relay }) => {
  document.getElementById('link').value = link ?? '';
  document.getElementById('relay').value = relay ?? '';
});
document.getElementById('save').onclick = async () => {
  await api.storage.local.set({ link: document.getElementById('link').value.trim(), relay: document.getElementById('relay').value.trim() });
  document.getElementById('ok').textContent = 'Saved.';
};

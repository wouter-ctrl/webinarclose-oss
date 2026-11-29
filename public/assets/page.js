// Hosted pages: show times in the visitor's own time zone, and a copy button for the personal link.
document.querySelectorAll('time[data-local]').forEach((el) => {
  const d = new Date(el.getAttribute('datetime'));
  if (isNaN(d)) return;
  el.textContent = new Intl.DateTimeFormat(el.dataset.local === 'nl' ? 'nl-NL' : 'en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }).format(d);
});
document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const input = document.getElementById(btn.dataset.copy);
    try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand('copy'); }
    btn.textContent = btn.dataset.done;
  });
});

(() => {
	// Pipeline tab switcher with arrow-key navigation.
	const pipeline = document.querySelector('[data-pipeline]');
	if (pipeline) {
		const tabs = Array.from(pipeline.querySelectorAll('[role="tab"]'));
		const panels = Array.from(pipeline.querySelectorAll('[role="tabpanel"]'));

		const activate = (nextTab) => {
			const step = nextTab.getAttribute('data-step');
			for (const tab of tabs) {
				const selected = tab === nextTab;
				tab.classList.toggle('is-active', selected);
				tab.setAttribute('aria-selected', selected ? 'true' : 'false');
				tab.setAttribute('tabindex', selected ? '0' : '-1');
			}
			for (const panel of panels) {
				const active = panel.getAttribute('data-panel') === step;
				panel.classList.toggle('is-active', active);
				panel.hidden = !active;
			}
		};

		for (const tab of tabs) {
			tab.addEventListener('click', () => activate(tab));
			tab.addEventListener('keydown', (event) => {
				const idx = tabs.indexOf(tab);
				if (idx === -1) return;
				let nextIdx = -1;
				if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
					nextIdx = (idx + 1) % tabs.length;
				} else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
					nextIdx = (idx - 1 + tabs.length) % tabs.length;
				} else if (event.key === 'Home') {
					nextIdx = 0;
				} else if (event.key === 'End') {
					nextIdx = tabs.length - 1;
				}
				if (nextIdx !== -1) {
					event.preventDefault();
					activate(tabs[nextIdx]);
					tabs[nextIdx].focus();
				}
			});
		}
	}

	// Copy-to-clipboard buttons for quickstart snippets.
	const copyButtons = document.querySelectorAll('[data-copy]');
	for (const btn of copyButtons) {
		const defaultLabel = btn.textContent;
		let resetTimer;
		btn.addEventListener('click', async () => {
			const text = btn.getAttribute('data-copy');
			if (!text) return;
			try {
				await navigator.clipboard.writeText(text);
				window.clearTimeout(resetTimer);
				btn.textContent = 'Copied';
				resetTimer = window.setTimeout(() => {
					btn.textContent = defaultLabel;
				}, 1600);
			} catch {
				// Clipboard API unavailable (non-HTTPS context or denied).
			}
		});
	}
})();

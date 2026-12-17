import { useState } from 'react';
import apiFetch from '@wordpress/api-fetch';
import { Button, Card, CardBody, CardHeader, Notice, SelectControl, Spinner } from '@wordpress/components';
import { extractRestError } from './authoring.tsx';

export interface AiModelOption {
	key: string;
	id: string;
	name: string;
	provider: string;
	provider_name: string;
}

export interface AiSettingsResponse {
	model: string;
	models: AiModelOption[];
}

export interface AdvancedSettingsProps {
	connectorsUrl?: string | null;
	onNotify?: (message: string, status?: 'info' | 'success' | 'error') => void;
	/** Optional fetcher override for tests. */
	fetchSettings?: () => Promise<AiSettingsResponse>;
	/** Optional saver override for tests. */
	saveSettings?: (model: string) => Promise<AiSettingsResponse>;
}

const defaultFetchSettings = () => apiFetch<AiSettingsResponse>({ path: '/graft/v1/ai-settings' });
const defaultSaveSettings = (model: string) => apiFetch<AiSettingsResponse>({ path: '/graft/v1/ai-settings', method: 'POST', data: { model } });

/**
 * Advanced site settings for administrators: lets admins override the AI model
 * Graft selects from the site's configured WordPress AI connectors.
 */
export function AdvancedSettings({
	connectorsUrl = null,
	onNotify,
	fetchSettings = defaultFetchSettings,
	saveSettings = defaultSaveSettings,
}: AdvancedSettingsProps) {
	const [open, setOpen] = useState(false);
	const [loading, setLoading] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [savedModel, setSavedModel] = useState<string>('');
	const [selectedModel, setSelectedModel] = useState<string>('');
	const [models, setModels] = useState<AiModelOption[] | null>(null);

	const load = async () => {
		setOpen(true);
		setLoading(true);
		setError(null);
		try {
			const data = await fetchSettings();
			setSavedModel(data.model ?? '');
			setSelectedModel(data.model ?? '');
			setModels(Array.isArray(data.models) ? data.models : []);
		} catch (e) {
			setError(await extractRestError(e, 'Could not load AI settings.'));
		} finally {
			setLoading(false);
		}
	};

	const save = async () => {
		setSaving(true);
		setError(null);
		try {
			const data = await saveSettings(selectedModel);
			setSavedModel(data.model ?? '');
			setSelectedModel(data.model ?? '');
			setModels(Array.isArray(data.models) ? data.models : []);
			onNotify?.(data.model ? `AI model set to ${data.model}.` : 'AI model reset to automatic selection.', 'success');
		} catch (e) {
			const message = await extractRestError(e, 'Could not save AI settings.');
			setError(message);
			onNotify?.(message, 'error');
		} finally {
			setSaving(false);
		}
	};

	const options: Array<{ value: string; label: string }> = [
		{ value: '', label: 'Automatic (first available non-legacy model)' },
		...(models ?? []).map((m) => ({
			value: m.key,
			label: m.provider_name ? `${m.name} (${m.provider_name})` : m.name,
		})),
	];
	if (savedModel && !options.some((opt) => opt.value === savedModel)) {
		options.push({ value: savedModel, label: `${savedModel} (currently unavailable)` });
	}

	const dirty = selectedModel !== savedModel;

	return (
		<Card data-graft-advanced-settings="">
			<CardHeader>
				<h2 style={{ margin: 0, fontSize: 'inherit' }}>Advanced settings</h2>
				<Button
					variant="secondary"
					data-graft-advanced-toggle=""
					onClick={() => (open ? setOpen(false) : void load())}
					disabled={loading}
				>
					{open ? 'Hide' : 'Configure'}
				</Button>
			</CardHeader>
			{!open ? null : (
				<CardBody>
					<div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
						{error ? (
							<Notice status="error" onRemove={() => setError(null)}>
								{error}
							</Notice>
						) : null}
						{loading ? <Spinner /> : null}
						{!loading && models !== null ? (
							<>
								<SelectControl
									data-graft-ai-model=""
									label="AI model"
									value={selectedModel}
									options={options}
									disabled={saving}
									onChange={setSelectedModel}
									help="Choose which model Graft uses for drafting, building, and AI capabilities. Legacy and deprecated models are excluded automatically."
									__nextHasNoMarginBottom
									__next40pxDefaultSize
								/>
								{models.length === 0 ? (
									<p className="description" style={{ margin: 0 }}>
										No active text-generation models were discovered.{' '}
										{connectorsUrl ? (
											<>
												Check your connectors under <a href={connectorsUrl}>Settings → Connectors</a>.
											</>
										) : (
											'Check your connectors under Settings → Connectors.'
										)}
									</p>
								) : null}
								<div style={{ display: 'flex', gap: 8 }}>
									<Button
										variant="primary"
										data-graft-save-ai-settings=""
										isBusy={saving}
										disabled={saving || !dirty}
										onClick={() => void save()}
									>
										Save
									</Button>
									<Button variant="secondary" disabled={saving || loading} onClick={() => void load()}>
										Refresh models
									</Button>
								</div>
							</>
						) : null}
					</div>
				</CardBody>
			)}
		</Card>
	);
}

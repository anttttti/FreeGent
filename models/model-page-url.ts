// Returns the canonical web page URL for a provider/model combination.
// Used in the catalog table and the model-update modal.
// A model id is free text for a custom endpoint: each path segment is encoded, the slashes stay.
const _path = (model: string): string => model.split('/').map(encodeURIComponent).join('/');
export function modelPageUrl(provider: string, model: string): string {
    switch (provider) {
        case 'openrouter':
            // Strip :free suffix — the page exists at the bare model path
            return `https://openrouter.ai/${_path(model.replace(/:free$/, ''))}`;
        case 'nvidia':
            return `https://build.nvidia.com/${_path(model)}`;
        case 'google':
            // Gemma models have a separate docs page from Gemini
            if (model.startsWith('gemma')) return 'https://ai.google.dev/gemma/docs/gemma-models';
            // Gemini: anchor by model name (e.g. #gemini-2.5-flash-lite)
            return `https://ai.google.dev/gemini-api/docs/models#${encodeURIComponent(model)}`;
        case 'groq':
            return 'https://console.groq.com/docs/models';
        case 'nous':
            // Models are vendor/name:free (e.g. stepfun/step-3.7-flash:free).
            // OpenRouter hosts the canonical model pages; Nous Portal index for the provider link.
            return model.includes('/')
                ? `https://openrouter.ai/${_path(model.replace(/:free$/, ''))}`
                : 'https://portal.nousresearch.com/models';
        case 'tokenharbor':
            return 'https://tokenharbor.ai/models';
        case 'kilo':
            return 'https://kilo.ai/models';
        case 'vercel':
            return 'https://vercel.com/ai-gateway/models';
        case 'moonmath':
            return `https://zro.moonmath.ai/docs/models/${encodeURIComponent(model.replace(/^zro\//, ''))}`;
        case 'requesty':
            return `https://www.requesty.ai/models/${_path(model)}`;
        case 'tokenrouter':
            return 'https://tokenrouter.com/';
        case 'numes':
            return 'https://numes.ai/models';
        case 'vultr':
            return 'https://api.vultrinference.com/docs/models/' + encodeURIComponent(model);
        default:
            return '';
    }
}

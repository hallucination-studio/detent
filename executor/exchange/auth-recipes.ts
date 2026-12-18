import { createHash, createHmac } from 'node:crypto';
import type { AuthRecipe } from './envelope.ts';

export function applyAuthRecipe(recipe: AuthRecipe, resolvedValues: Record<string, string>, req: {
  method: string; pathWithQuery: string; bodySha256?: string; date?: string;
}): Record<string, string> {
  function value(key: string) {
    const v = resolvedValues[key];
    if (!v || /[\r\n\0]/.test(v)) throw Error('INVALID_IDENTITY');
    return v;
  }
  switch (recipe.kind) {
    case 'none': return {};
    case 'bearer': return { Authorization: 'Bearer ' + value('token') };
    case 'header': return { [recipe.headerName]: value('value') };
    case 'basic': return { Authorization: 'Basic ' + Buffer.from(value('username') + ':' + value('password')).toString('base64') };
    case 'http-signature-hmac-sha256': {
      const keyId = value('keyId');
      if (!/^[\w.-]+$/.test(keyId)) throw Error('INVALID_IDENTITY');
      const hash = req.bodySha256 ?? createHash('sha256').digest('hex');
      if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('INVALID_BODY_HASH');
      const result: Record<string, string> = { ...recipe.staticHeaders, Accept: recipe.accept, Date: req.date ?? new Date().toUTCString() };
      const names = recipe.headers.map(name => name.toLowerCase());
      const lines = names.map(name => {
        let v: string;
        switch (name) {
          case '(request-target)': v = req.method.toLowerCase() + ' ' + req.pathWithQuery; break;
          case 'accept': v = result.Accept; break;
          case 'date': v = result.Date; break;
          case 'digest': v = result.Digest = 'SHA-256=' + Buffer.from(hash, 'hex').toString('base64'); break;
          case 'x-content-sha256': v = result['X-Content-SHA256'] = hash; break;
          default: {
            const key = Object.keys(result).find(k => k.toLowerCase() === name);
            if (!key) throw Error('UNKNOWN_SIGNED_HEADER');
            v = result[key];
          }
        }
        return name + ': ' + v;
      });
      const signature = createHmac('sha256', value('secret')).update(lines.join('\n')).digest('base64');
      result[recipe.headerName] = recipe.format.replaceAll('{keyId}', keyId).replaceAll('{headers}', names.join(' '))
        .replaceAll('{signature}', signature);
      return result;
    }
  }
}

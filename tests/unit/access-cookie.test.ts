// The preview proxy passes a previewed page's cookies on to the dev server, but never Crew's access
// cookie: cookies aren't kept apart by port, so the browser sends it to the preview too.
import { describe, expect, it } from 'vitest';
import { withoutAccessCookie } from '../../server/security';

describe('withoutAccessCookie', () => {
  it("drops Crew's access cookie and keeps the rest", () => {
    expect(withoutAccessCookie('a=1; vc_token=SECRET; b=2')).toBe('a=1; b=2');
    expect(withoutAccessCookie('vc_token=SECRET')).toBeUndefined();
    expect(withoutAccessCookie(' vc_token = SECRET ;session=x')).toBe('session=x');
    expect(withoutAccessCookie('vc_token_other=1; xvc_token=2')).toBe('vc_token_other=1; xvc_token=2');
    expect(withoutAccessCookie(undefined)).toBeUndefined();
  });
});

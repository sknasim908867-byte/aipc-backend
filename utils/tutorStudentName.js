/**
 * Personalize AI tutor explanations with the learner's first name.
 */

export function resolveStudentFirstName(user, bodyName) {
  const fromBody = String(bodyName || '').trim();
  if (fromBody) return fromBody.split(/\s+/)[0].slice(0, 32);
  const fromUser = String(
    user?.name || user?.firstName || user?.displayName || user?.username || '',
  ).trim();
  if (fromUser) return fromUser.split(/\s+/)[0].slice(0, 32);
  return 'Friend';
}

/** Replace generic "Student" labels in cached / fresh tutor text. */
export function personalizeTutorExplanation(text, firstName) {
  const name = String(firstName || '').trim();
  if (!text || !name || name === 'Friend') return text;
  let out = String(text);
  out = out.replace(/\bStudent ne\b/gi, `${name} ne`);
  out = out.replace(/\bStudent ने\b/g, `${name} ने`);
  out = out.replace(/\bStudent ta\b/gi, `${name} ta`);
  out = out.replace(/\bStudent(\s+skip)/gi, `${name}$1`);
  out = out.replace(/\bthe student('s)?\b/gi, (_, ap) => `${name}${ap || ''}`);
  out = out.replace(/\bStudent\b/g, name);
  out = out.replace(/\bstudent\b/g, name);
  return out;
}

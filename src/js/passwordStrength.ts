export interface PasswordStrengthResult {
  score: number; // 0 (vacía), 1 (débil), 2 (aceptable), 3 (segura), 4 (muy robusta)
  label: string;
}

/**
 * Evalúa la fortaleza de una contraseña siguiendo criterios NIST SP 800-63B.
 */
export function evaluatePasswordStrength(password: string): PasswordStrengthResult {
  if (!password) {
    return { score: 0, label: "" };
  }

  // NIST SP 800-63B: La longitud es el factor primordial
  if (password.length < 8) {
    return { score: 1, label: "Muy corta (mín. 8)" };
  }

  let points = 0;

  // 1. Longitud progresiva
  if (password.length >= 8) points += 1;
  if (password.length >= 12) points += 1;
  if (password.length >= 16) points += 1;

  // 2. Diversidad de conjuntos de caracteres
  let poolCount = 0;
  if (/[a-z]/.test(password)) poolCount++;
  if (/[A-Z]/.test(password)) poolCount++;
  if (/[0-9]/.test(password)) poolCount++;
  if (/[^a-zA-Z0-9]/.test(password)) poolCount++;

  if (poolCount >= 3) points += 1;
  if (poolCount >= 4) points += 1;

  // 3. Penalizaciones por patrones evidentes
  const isRepetitive = /(.)\1{2,}/.test(password);
  const isSequential = /012|123|234|345|456|567|678|789|890|abc|bcd|cde|def/i.test(password);
  const isCommonPattern = /password|contrase|videoclub|qwerty|asdfgh/i.test(password);

  if (isRepetitive || isSequential || isCommonPattern) {
    points = Math.max(1, points - 1);
  }

  if (points <= 1) {
    return { score: 1, label: "Débil" };
  } else if (points === 2) {
    return { score: 2, label: "Aceptable" };
  } else if (points <= 4) {
    return { score: 3, label: "Segura" };
  } else {
    return { score: 4, label: "Muy robusta" };
  }
}

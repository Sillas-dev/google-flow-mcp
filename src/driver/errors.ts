/** Falha explícita do Flow (card de erro). ÚNICA classe que o queue retenta. */
export class FlowFailure extends Error {
  readonly name = "FlowFailure";
}
/** Recusa de política/segurança. Nunca retentada. */
export class PolicyRefusal extends Error {
  readonly name = "PolicyRefusal";
}
/** Estourou o tempo. NUNCA retentada: o Flow pode ter cobrado e ainda estar gerando. */
export class FlowTimeout extends Error {
  readonly name = "FlowTimeout";
}
/** Guarda de créditos barrou o envio (nada foi gasto). */
export class CreditGuardError extends Error {
  readonly name = "CreditGuardError";
}
/** Outro processo já detém o lock da fila. */
export class LockError extends Error {
  readonly name = "LockError";
}
/** A UI do Flow não ficou na configuração esperada (ou a cotação não bate com a estimativa): nada foi enviado. Herda o name de CreditGuardError (não derruba o driver). */
export class SettingsMismatchError extends CreditGuardError {}
/** Quadro/imagem sem aprovação de revisão válida (sha256 atual) antes de subir ao Flow: nada foi enviado. Herda o name de CreditGuardError (não derruba o driver, nunca retentada). */
export class ReviewGateError extends CreditGuardError {}

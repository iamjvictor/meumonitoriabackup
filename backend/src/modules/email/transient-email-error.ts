/** Falha temporária na preparação de um e-mail (ex.: consulta ao Asaas indisponível): a outbox agenda um novo envio. */
export class TransientEmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientEmailError';
  }
}

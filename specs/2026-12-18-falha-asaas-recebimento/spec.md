# Mensagens na criação de conta de recebimento

A configuração usa `POST /accounts` no Asaas. O formulário valida os dados antes de chamar a API. A API valida novamente e reserva uma operação antes de pedir a criação. Em caso de resultado incerto, a operação bloqueia uma segunda criação até reconciliação.

Em homologação, houve 403 sem corpo. A permissão de criação vem da integração com a conta-pai; o 403 isolado não revela a causa exata. O Asaas documenta o 400 para CEP não localizado, mas um 400 ou `invalid_object` genérico não identifica campo. [Referência do Asaas](https://docs.asaas.com/reference/criar-subconta) · [Códigos HTTP](https://docs.asaas.com/reference/codigos-http-das-respostas)

## Requisitos e aceite

- **AC-01**. Preservar retorno 422 e mensagens de campo da validação local. Rejeição do provedor só destaca campo quando o conteúdo oferece evidência de uma correção específica.
- **AC-02**. Para validação de CEP devolvida pelo Asaas, orientar a correção do CEP com mensagem própria. Um 400 desconhecido pede contato com o responsável, sem atribuir erro ao cadastro.
- **AC-03**. Em 401/403 do Asaas, explicar falha de autorização no provedor e orientar contato com a pessoa responsável pelo MeuMonitorIA. Preservar o código de permissão já consumido pela UI.
- **AC-04**. Em limite, indisponibilidade ou resultado incerto, explicar a falha na comunicação com o Asaas. Em reconciliação, manter a instrução de não enviar outro cadastro e orientar contato. A mensagem não afirma que houve aviso à equipe.
- **AC-05**. Retornar e registrar informações de diagnóstico sem o corpo de erro, descrições que podem conter dados de cadastro ou credenciais. A interface usa erros de campo estruturados e não tenta deduzi-los pela mensagem geral.
- **AC-06**. Validar por caso de uso, controlador por injeção e testes de frontend. Usar respostas simuladas. Sem chamada real ao provedor ou deploy.

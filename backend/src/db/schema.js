import { pgTable, uuid, text, boolean, timestamp, jsonb, integer, primaryKey, uniqueIndex, index } from 'drizzle-orm/pg-core';

export const tenants = pgTable('tenants', {
  id:                 uuid('id').primaryKey().defaultRandom(),
  slug:               text('slug').notNull().unique(),
  nome:               text('nome').notNull(),
  nomeFantasia:       text('nome_fantasia'),
  logoUrl:            text('logo_url'),
  corPrimaria:        text('cor_primaria').default('#0066CC'),
  cnpj:               text('cnpj'),
  telefone:           text('telefone'),
  whatsappContato:    text('whatsapp_contato'),
  email:              text('email'),
  website:            text('website'),
  endereco:           text('endereco'),
  cidade:             text('cidade'),
  uf:                 text('uf'),
  cep:                text('cep'),
  whatsappNumberId:   text('whatsapp_number_id').unique(),
  whatsappToken:      text('whatsapp_token'),
  whatsappTokenExpiraEm: timestamp('whatsapp_token_expira_em'),
  webhookVerifyToken: text('webhook_verify_token').notNull(),
  // Saudação fixa que abre a conversa, antes do bot responder. Texto do
  // provedor, enviado palavra por palavra — é marca, não resposta, então não
  // passa pelo modelo. Nulo ou vazio desliga.
  //
  // boasVindasQuando: 'primeiro_contato' manda só na primeira conversa daquele
  // cliente; 'sempre' manda a cada conversa nova. A diferença é dinheiro: cada
  // envio é uma mensagem de WhatsApp a mais, cobrada depois da franquia.
  // Id do setor que recebe os chamados abertos pelo painel. Precisa ser
  // configurado porque o IXC não expõe a tabela de setores por API — e os ids
  // variam por provedor: no Mataverde é 1, na Microdata são 2 e 4.
  chamadoSetorPadrao: text('chamado_setor_padrao'),
  mensagemBoasVindas: text('mensagem_boas_vindas'),
  boasVindasQuando:   text('boas_vindas_quando').default('primeiro_contato'),
  systemPrompt:       text('system_prompt').notNull(),
  nomeAssistente:     text('nome_assistente').default('Assistente'),
  sgpTipo:            text('sgp_tipo'),   // 'atlaz' | 'ixc' | 'mkauth' | 'generico'
  sgpApiUrl:          text('sgp_api_url'),
  sgpApiKey:          text('sgp_api_key'),
  exigirDocumento:    boolean('exigir_documento').default(false), // ignora o número do WhatsApp: só identifica por CPF/CNPJ
  plano:              text('plano').default('basic'),
  mpPaymentId:        text('mp_payment_id'),
  // null | 'trial' | 'pendente' | 'ativo' | 'suspenso' | 'externo'
  // 'externo' = mensalidade acertada por fora (boleto, transferência, combinado
  // direto). O cron de recorrência só procura 'ativo' e 'pendente', então quem
  // está como 'externo' não recebe PIX nem é suspenso por não pagá-lo.
  statusPagamento:    text('status_pagamento'),
  proximoVencimento:  timestamp('proximo_vencimento'),
  wabaId:             text('waba_id'),
  whatsappConectadoEm: timestamp('whatsapp_conectado_em'),
  ativo:              boolean('ativo').default(true),
  horarios:           jsonb('horarios'),
  assinaturaTipo:     text('assinatura_tipo'),   // 'zapsign' | 'd4sign' | null
  assinaturaToken:    text('assinatura_token'),
  assinaturaExtra:    jsonb('assinatura_extra'), // { templateToken, cofreUuid, cryptKey }
  // Qual modelo de contrato este provedor emite: 'residencial' (padrão) ou
  // 'dedicado' (link dedicado, com SLA e contrato de permanência em anexo).
  // Fica no provedor e não na tela de envio porque é característica do que ele
  // vende — depender do atendente lembrar de escolher é onde sai errado.
  contratoModelo:     text('contrato_modelo').default('residencial'),
  // Quanto dura o desbloqueio em confiança neste provedor, em texto ("24 horas").
  // O IXC não devolve esse prazo na resposta — ele é config global de lá —, e sem
  // ele o cliente é desbloqueado sem saber que expira. Atlaz e TSMX devolvem a
  // data e não usam este campo.
  desbloqueioPrazo:   text('desbloqueio_prazo'),
  lembreteFaturaAtivo:         boolean('lembrete_fatura_ativo').default(false),
  lembreteFaturaTemplatePre:   text('lembrete_fatura_template_pre'), // nome do template aprovado — D-1
  lembreteFaturaTemplatePos:   text('lembrete_fatura_template_pos'), // nome do template aprovado — D+5
  lembreteFaturaIdioma:        text('lembrete_fatura_idioma').default('pt_BR'),
  // Quando preenchido, substitui o PIX/boleto na variável do template pelo
  // link da central do assinante do provedor — nulo mantém o PIX/boleto.
  lembreteFaturaLinkAssinante: text('lembrete_fatura_link_assinante'),
  // Quantos dias depois do vencimento sai o lembrete de cobrança. Era fixo em
  // 5 para todo mundo; a UaiFibra cobra a partir de 15.
  lembreteFaturaDiasPos:       integer('lembrete_fatura_dias_pos').default(5),
  // true = o template de lembrete tem botao de URL no lugar do codigo PIX no
  // corpo. O WhatsApp nao deixa selecionar parte do texto de uma mensagem:
  // pressionar o balao copia tudo, e o cliente nao conseguia copiar so o PIX.
  // Com o botao, o corpo vai com 4 variaveis e o link da pagina de pagamento
  // vai no botao. Mantido como flag porque a troca depende da Meta aprovar a
  // edicao do template: ate la o provedor continua no formato de 5 variaveis.
  lembreteFaturaBotaoUrl:      boolean('lembrete_fatura_botao_url').default(false),
  // Aviso de internet suspensa: template com dois botões de resposta rápida
  // ("Quero liberar agora" / "Enviar minha fatura") para quem está cortado
  // por inadimplência. É cobrança paga pela Meta e vai para cliente irritado,
  // então nasce desligado e cada campo abaixo é um freio.
  avisoSuspensaoAtivo:    boolean('aviso_suspensao_ativo').default(false),
  avisoSuspensaoTemplate: text('aviso_suspensao_template'),
  // Códigos de `status_internet` do SGP que significam "cortado por falta de
  // pagamento", separados por vírgula. NÃO tem padrão de propósito: o código
  // muda de instalação para instalação (na Express é 'CA') e um palpite aqui
  // é cobrança enviada a cliente em dia. Vazio = não manda nada.
  avisoSuspensaoStatus:   text('aviso_suspensao_status'),
  // Teto de atraso, em dias, contado da fatura vencida mais antiga do contrato.
  // Acima disso não vale template: quem está cortado há meses não religa por
  // WhatsApp, e o caso é negociação com atendente. Na Express havia um contrato
  // com 1.143 dias de atraso na mesma lista dos de 10 dias.
  avisoSuspensaoMaxDias:  integer('aviso_suspensao_max_dias').default(30),
  // false = conversa em atendimento humano nunca é encerrada pela varredura de
  // inatividade (fica aberta até o atendente resolver e fechar manualmente).
  // Default true preserva o comportamento de sempre pra quem não pediu isso.
  encerrarHumanoPorInatividade: boolean('encerrar_humano_por_inatividade').default(true),
  // false = o bot não encerra a conversa na hora ao fim de um lembrete ou
  // comprovante; ela segue aberta e só fecha pela inatividade abaixo.
  encerrarSemAtendente: boolean('encerrar_sem_atendente').default(true),
  // false = conversa que já foi transferida e está na fila ('aguardando', sem
  // ninguém assumido) nunca é encerrada pela varredura de inatividade.
  //
  // É diferente do flag acima: aquele protege quem JÁ tem atendente; este
  // protege quem ainda não tem. Sem ele a fila esvaziava sozinha — na UaiFibra,
  // 159 conversas em 60 dias foram fechadas pelo relógio sem ninguém ter
  // atendido, e 79 desses clientes ainda receberam a pesquisa de satisfação de
  // um atendimento que não houve.
  //
  // Default true preserva o comportamento de sempre pra quem não pediu isso.
  encerrarFilaPorInatividade: boolean('encerrar_fila_por_inatividade').default(true),
  // Resposta a quem só avisa que vai pagar depois do lembrete de fatura.
  // Vazio = o texto padrão. {nome} vira o primeiro nome do cliente — a Express
  // pediu "Certinho, Viviane!", e cada provedor tem o seu jeito de falar.
  respostaLembrete: text('resposta_lembrete'),
  // Nomes que aparecem legitimamente como RECEBEDOR nos comprovantes deste
  // provedor, um por linha.
  //
  // A regra do bot era "recebedor com nome de pessoa = pagamento por fora,
  // transfere". Isso inverte em quem recebe na conta de pessoa física: o PIX
  // que o próprio bot manda na Express paga CARLOS GABRIEL DO NASCIMENTO, e
  // 185 comprovantes legítimos em 60 dias viraram transferência. Na Microdata
  // um terço dos PIX paga ALLAN LOPES RIBEIRO, mesmo caso.
  recebedoresLegitimos: text('recebedores_legitimos'),
  // Horas sem nenhuma mensagem até a conversa ser encerrada (1 a 24). A
  // UaiFibra usa 7: o que chega de madrugada ainda está na fila de manhã.
  horasInatividade: integer('horas_inatividade').default(4),
  // false = nunca mostrar PIX na 2ª via/boleto, mesmo que o SGP devolva um
  // código — alguns provedores não trabalham com PIX e o código que o SGP
  // gera (híbrido do boleto) não é uma opção real de pagamento pra eles.
  // Default true preserva o comportamento de sempre pra quem não pediu isso.
  aceitaPix:          boolean('aceita_pix').default(true),
  // false = não perguntar a nota de 0 a 10 ao fim do atendimento. Além do
  // gosto do provedor, a pergunta é uma mensagem a mais por atendimento
  // encerrado — conta na franquia da Meta e aparece na fatura de quem passar
  // dela. Default true preserva o comportamento de sempre.
  npsAtivo:           boolean('nps_ativo').default(true),
  // Números particulares do dono: o número do provedor também é o pessoal
  // dele, e mensagem de família não é atendimento. Mensagem que vem daqui não
  // é respondida pela IA, não abre conversa e não é gravada — ele responde pelo
  // aparelho, como já fazia. Não gravar é de propósito: a alternativa seria a
  // conversa dele com a mulher aparecendo na fila para os atendentes lerem.
  //
  // Texto livre, um por linha, normalizado só na comparação (ver
  // services/telefone.js).
  numerosIgnorados:   text('numeros_ignorados'),

  // Quanto o provedor paga por mensagem, em reais.
  //
  // Nao e constante no codigo de proposito: quem paga a Meta e o provedor, e a
  // cobranca dele passa por um parceiro (a API responde "o CUSTO nao e mostrado
  // para empresas que fazem cobrancas por meio de um parceiro"). Cada parceiro
  // poe a margem dele, entao a tarifa e diferente em cada provedor e so ele tem
  // o numero, na fatura. Vazio: o painel mostra contagem e nao inventa reais.
  //
  // Duas tarifas porque sao duas categorias com preco diferente: as respostas
  // do atendimento sao `service` e os lembretes de fatura sao `utility`.
  custoMsgServico:    text('custo_msg_servico'),
  custoMsgUtilidade:  text('custo_msg_utilidade'),
  criadoEm:           timestamp('criado_em').defaultNow(),
  atualizadoEm:       timestamp('atualizado_em').defaultNow(),
});

export const filiais = pgTable('filiais', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  tenantId:              uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  nome:                  text('nome').notNull(),
  cidade:                text('cidade').notNull(),
  uf:                    text('uf'),
  ativo:                 boolean('ativo').default(true),
  whatsappNumberId:      text('whatsapp_number_id').unique(),
  whatsappToken:         text('whatsapp_token'),
  whatsappTokenExpiraEm: timestamp('whatsapp_token_expira_em'),
  wabaId:                text('waba_id'),
  whatsappConectadoEm:   timestamp('whatsapp_conectado_em'),
  criadoEm:              timestamp('criado_em').defaultNow(),
});

// Números de WhatsApp adicionais de uma filial — uma filial pode atender por
// mais de um número (ex: um fixo antigo e um celular novo apontando pra
// mesma cidade). filiais.whatsappNumberId continua sendo o número principal;
// esta tabela guarda os extras.
export const filialWhatsappExtra = pgTable('filial_whatsapp_extra', {
  id:                    uuid('id').primaryKey().defaultRandom(),
  filialId:              uuid('filial_id').notNull().references(() => filiais.id, { onDelete: 'cascade' }),
  rotulo:                text('rotulo'), // ex: "Fixo"
  whatsappNumberId:      text('whatsapp_number_id').notNull().unique(),
  whatsappToken:         text('whatsapp_token').notNull(),
  whatsappTokenExpiraEm: timestamp('whatsapp_token_expira_em'),
  wabaId:                text('waba_id'),
  whatsappConectadoEm:   timestamp('whatsapp_conectado_em').defaultNow(),
  criadoEm:              timestamp('criado_em').defaultNow(),
});

export const tenantUsers = pgTable('tenant_users', {
  id:        uuid('id').primaryKey().defaultRandom(),
  tenantId:  uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  filialId:  uuid('filial_id').references(() => filiais.id),
  nome:      text('nome').notNull(),
  email:     text('email').notNull(),
  senhaHash: text('senha_hash').notNull(),
  role:      text('role').default('agente'),
  // Papéis: superadmin, admin, agente e tecnico. O técnico de campo não entra
  // no inbox — ele só enxerga a fila de O.S. dele, pelo celular.
  ativo:     boolean('ativo').default(true),
  // Id do colaborador correspondente no SGP do provedor (no IXC, a tabela
  // funcionarios). É por ele que a O.S. é atribuída lá.
  ixcTecnicoId: text('ixc_tecnico_id'),
  // Foto do atendente, guardada como data URI igual ao logo do provedor — o
  // projeto não tem storage de arquivo e não vale criar um para um avatar.
  // O frontend reduz para 96px antes de enviar, então são poucos KB.
  //
  // fotoVersao existe para o cache do navegador: a foto é servida por uma rota
  // própria (e não no corpo da presença, consultada a cada 15s), com cache
  // longo. Trocar a foto muda a versão e só então o navegador busca de novo.
  fotoUrl:    text('foto_url'),
  fotoVersao: text('foto_versao'),
  criadoEm:  timestamp('criado_em').defaultNow(),
});

export const superAdmins = pgTable('super_admins', {
  id:        uuid('id').primaryKey().defaultRandom(),
  email:     text('email').notNull().unique(),
  senhaHash: text('senha_hash').notNull(),
  nome:      text('nome').notNull(),
  criadoEm:  timestamp('criado_em').defaultNow(),
});

export const clientes = pgTable('clientes', {
  id:             uuid('id').primaryKey().defaultRandom(),
  tenantId:       uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  whatsapp:       text('whatsapp').notNull(),
  nome:           text('nome'),
  contratoId:     text('contrato_id'),
  statusContrato: text('status_contrato'),
  filialNome:     text('filial_nome'),
  ultimoContato:  timestamp('ultimo_contato'),
  criadoEm:       timestamp('criado_em').defaultNow(),
});

export const conversas = pgTable('conversas', {
  id:              uuid('id').primaryKey().defaultRandom(),
  tenantId:        uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  clienteId:       uuid('cliente_id').notNull().references(() => clientes.id),
  filialId:        uuid('filial_id').references(() => filiais.id),
  status:          text('status').default('bot'),
  agenteId:        uuid('agente_id').references(() => tenantUsers.id),
  motivoHandoff:   text('motivo_handoff'),
  // Alguem respondeu esta conversa pelo aparelho, na coexistencia.
  //
  // Nao da para usar agenteId para isso: quem responde pelo celular nao e
  // usuario do painel, e preencher agenteId tiraria a conversa da fila de quem
  // deveria acompanha-la (ver processarEcho). Sem este sinal, todo relatorio
  // que pergunta "foi para humano?" por agenteId responde "nao" para os
  // provedores que atendem pelo celular — e eram justamente os dois que mais
  // atendem assim, Mataverde e Express, que apareciam como se o bot tivesse
  // resolvido tudo sozinho.
  atendidaNoCelular: boolean('atendida_no_celular').default(false),
  // Conversa aberta por um aviso que não espera resposta — hoje, o template
  // que comunica a mudança de número.
  //
  // O cliente recebe "salve nosso novo contato" e responde "ok" ou "quem é?".
  // Sem isto o bot se apresentaria e puxaria atendimento do nada, em cima de
  // um recado que não pedia nada. A mensagem dele continua sendo gravada e
  // aparece no painel: quem decide se responde é o atendente, não a IA.
  botSilenciado:   boolean('bot_silenciado').default(false),
  resumoIa:        text('resumo_ia'),
  tags:            jsonb('tags').default('[]'),
  ultimaMensagem:  text('ultima_mensagem'),
  ultimaMsgEm:     timestamp('ultima_msg_em'),
  ultimaMsgOrigem: text('ultima_msg_origem'),
  ultimaMsgNome:   text('ultima_msg_nome'),
  iniciadaEm:      timestamp('iniciada_em').defaultNow(),
  encerradaEm:     timestamp('encerrada_em'),
  contratoUuid:    text('contrato_uuid'),
  contratoStatus:  text('contrato_status'), // 'pendente' | 'assinado'
  contratoEnviadoEm: timestamp('contrato_enviado_em'),
  // phone_number_id que efetivamente recebeu essa conversa — diferente de
  // filialId, que é só o roteamento de fila pro agente (pode vir do SGP por
  // cidade do cliente, sem relação nenhuma com qual número recebeu a msg).
  // Usado pra buscar mídia e responder pelo número/token corretos.
  numeroRecebidoId: text('numero_recebido_id'),
  // CPF/CNPJ que o cliente já informou e o SGP confirmou nesta conversa. Sem
  // guardar, a identificação morria no fim da mensagem: a próxima recomeçava
  // do zero pelo telefone e, se o número não estivesse vinculado no SGP, o bot
  // pedia o documento de novo — e depois o "ID do cliente", que ninguém sabe.
  documentoValidado: text('documento_validado'),
});

export const mensagens = pgTable('mensagens', {
  id:         uuid('id').primaryKey().defaultRandom(),
  conversaId: uuid('conversa_id').notNull().references(() => conversas.id, { onDelete: 'cascade' }),
  origem:     text('origem').notNull(),
  conteudo:   text('conteudo').notNull(),
  wamid:      text('wamid').unique(),
  midiaUrl:   text('midia_url'),
  // 'falhou' entra quando o envio para a Meta estourou. Sem esse estado o
  // painel mostrava o balão como enviado e o cliente nunca recebia nada — a
  // tela afirmava o que não tinha acontecido.
  status:     text('status').default('enviada'), // 'enviada' | 'entregue' | 'lida' | 'falhou'
  erro:       text('erro'),
  agenteNome: text('agente_nome'),
  // Resposta citando outra mensagem, como no WhatsApp. Guarda o wamid do que
  // foi citado, não o id interno: é esse mesmo valor que vai no
  // `context.message_id` da Meta, então o cliente vê a citação no celular
  // dele em vez de só a gente ver no painel.
  respondeA:  text('responde_a'),
  enviadaEm:  timestamp('enviada_em').defaultNow(),
});

export const atalhos = pgTable('atalhos', {
  id:       uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  titulo:   text('titulo').notNull(),
  atalho:   text('atalho'),
  conteudo: text('conteudo').notNull(),
  criadoEm: timestamp('criado_em').defaultNow(),
});

export const webhookLog = pgTable('webhook_log', {
  wamid:       text('wamid').primaryKey(),
  tenantId:    uuid('tenant_id').notNull().references(() => tenants.id),
  processado:  boolean('processado').default(false),
  recebidoEm:  timestamp('recebido_em').defaultNow(),
});

export const pushSubscriptions = pgTable('push_subscriptions', {
  id:         uuid('id').primaryKey().defaultRandom(),
  userId:     uuid('user_id').notNull().references(() => tenantUsers.id, { onDelete: 'cascade' }),
  tenantId:   uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  endpoint:   text('endpoint').notNull().unique(),
  keys:       jsonb('keys').notNull(),
  criadoEm:  timestamp('criado_em').defaultNow(),
});

export const npsRespostas = pgTable('nps_respostas', {
  id:              uuid('id').primaryKey().defaultRandom(),
  tenantId:        uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  conversaId:      uuid('conversa_id').references(() => conversas.id),
  clienteId:       uuid('cliente_id').notNull().references(() => clientes.id),
  clienteWhatsapp: text('cliente_whatsapp').notNull(),
  aguardando:      boolean('aguardando').default(true),
  nota:            integer('nota'),
  categoria:       text('categoria'), // 'promotor' | 'neutro' | 'detrator'
  enviadoEm:       timestamp('enviado_em').defaultNow(),
  respondidoEm:    timestamp('respondido_em'),
});

export const incidentes = pgTable('incidentes', {
  id:          uuid('id').primaryKey().defaultRandom(),
  tenantId:    uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  titulo:      text('titulo').notNull(),
  descricao:   text('descricao'),
  mensagemBot: text('mensagem_bot'),
  status:      text('status').default('ativo'),
  criadoEm:   timestamp('criado_em').defaultNow(),
  resolvidoEm: timestamp('resolvido_em'),
});

// Dedup dos lembretes de pós-vencimento: a consulta ao SGP passou a olhar uma
// janela de dias (não mais uma data exata), então a mesma fatura em aberto
// aparece em vários dias seguidos — sem isso, mandaria o lembrete de novo a
// cada execução até o cliente pagar.
export const lembreteFaturaEnviados = pgTable('lembrete_fatura_enviados', {
  id:        uuid('id').primaryKey().defaultRandom(),
  tenantId:  uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  tituloId:  text('titulo_id').notNull(),
  tipo:      text('tipo').notNull(), // 'pos' (pré-vencimento continua data exata, não precisa)
  enviadoEm: timestamp('enviado_em').defaultNow(),
}, (t) => ({
  unico: uniqueIndex('idx_lembrete_enviado_unico').on(t.tenantId, t.tituloId, t.tipo),
}));

// Clientes cujo número não recebe o lembrete de fatura: sem telefone no SGP,
// telefone de enfeite, ou a Meta recusou/não entregou (131026 — "não tem
// WhatsApp"). Uma linha por cliente, com o motivo mais recente; sai sozinha
// quando um lembrete volta a ser entregue. É a lista que o provedor usa para
// corrigir o cadastro.
export const lembreteProblemas = pgTable('lembrete_problemas', {
  id:           uuid('id').primaryKey().defaultRandom(),
  tenantId:     uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  documento:    text('documento').notNull(),
  clienteNome:  text('cliente_nome'),
  telefone:     text('telefone'),
  motivo:       text('motivo').notNull(),
  atualizadoEm: timestamp('atualizado_em').defaultNow(),
}, (t) => ({
  unico: uniqueIndex('idx_lembrete_problema_unico').on(t.tenantId, t.documento),
}));

// Liga o id da mensagem na Meta ao cliente do lembrete. A Meta só conta que
// não entregou depois, pelo webhook de status, e lá vem só o id. Limpa em 30 dias.
export const lembreteWamids = pgTable('lembrete_wamids', {
  wamid:       text('wamid').primaryKey(),
  tenantId:    uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  documento:   text('documento').notNull(),
  clienteNome: text('cliente_nome'),
  telefone:    text('telefone'),
  enviadoEm:   timestamp('enviado_em').defaultNow(),
});

// Consumo de tokens da API de IA, somado por provedor/dia/modelo.
//
// Agregado, e não uma linha por chamada: o laço de ferramentas faz duas ou três
// chamadas por mensagem do cliente, e guardar cada uma encheria a tabela sem
// responder nada que o total do dia já não responda. Assim são ~5 provedores ×
// 2 modelos × 365 dias por ano, e não precisa de job de limpeza.
//
// Diferente de uso_ia logo abaixo, que conta mensagens contra o limite do
// plano. Esta aqui é sobre dinheiro gasto na API.
export const usoTokensIa = pgTable('uso_tokens_ia', {
  tenantId:     uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  dia:          text('dia').notNull(),    // AAAA-MM-DD no horário de Brasília
  modelo:       text('modelo').notNull(),
  chamadas:     integer('chamadas').default(0),
  entrada:      integer('entrada').default(0),
  saida:        integer('saida').default(0),
  cacheEscrito: integer('cache_escrito').default(0),
  cacheLido:    integer('cache_lido').default(0),
}, (t) => ({
  pk: primaryKey({ columns: [t.tenantId, t.dia, t.modelo] }),
}));

// O que o assistente resolveu sozinho no sistema do provedor — segunda via
// entregue, desbloqueio feito. Antes isso só existia diluído no texto das
// conversas, e a tela de Resultados não tinha como contar. Só entra o que deu
// certo: é o que conta como trabalho poupado.
export const acoesBot = pgTable('acoes_bot', {
  id:         uuid('id').primaryKey().defaultRandom(),
  tenantId:   uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  conversaId: uuid('conversa_id').references(() => conversas.id, { onDelete: 'set null' }),
  acao:       text('acao').notNull(), // 'segunda_via' | 'desbloqueio'
  criadoEm:   timestamp('criado_em').defaultNow(),
});

export const usoIa = pgTable('uso_ia', {
  tenantId:        uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  mes:             text('mes').notNull(), // YYYY-MM
  contagem:        integer('contagem').default(0),
  alertasEnviados: jsonb('alertas_enviados').default('[]'),
}, (t) => ({
  pk: primaryKey({ columns: [t.tenantId, t.mes] }),
}));

// Tarefa que a equipe precisa lembrar de fazer. Nasceu porque a aba "Lembrete"
// do chat só gravava nota interna: o texto ficava enterrado na conversa e
// sumia de vista quando ela encerrava por inatividade.
export const lembretes = pgTable('lembretes', {
  id:            uuid('id').primaryKey().defaultRandom(),
  tenantId:      uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  // Some junto se a conversa for apagada, mas o lembrete continua vivo.
  conversaId:    uuid('conversa_id').references(() => conversas.id, { onDelete: 'set null' }),
  clienteId:     uuid('cliente_id').references(() => clientes.id, { onDelete: 'set null' }),
  texto:         text('texto').notNull(),
  // Nulo = é da equipe inteira, ninguém em particular.
  responsavelId: uuid('responsavel_id').references(() => tenantUsers.id, { onDelete: 'set null' }),
  venceEm:       timestamp('vence_em'),          // nulo = sem prazo
  avisadoEm:     timestamp('avisado_em'),        // push do vencimento já disparado
  concluidoEm:   timestamp('concluido_em'),
  concluidoPor:  uuid('concluido_por').references(() => tenantUsers.id, { onDelete: 'set null' }),
  criadoPor:     uuid('criado_por').references(() => tenantUsers.id, { onDelete: 'set null' }),
  criadoEm:      timestamp('criado_em').defaultNow(),
});

// Histórico de envio das faturas do ISPDesk ao responsável de cada provedor.
// Sem isto o envio não deixava rastro: "será que foi mesmo?" não tinha resposta
// no painel, e a falha do job automático sumia num catch vazio.
export const cobrancaEnvios = pgTable('cobranca_envios', {
  id:        uuid('id').primaryKey().defaultRandom(),
  tenantId:  uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  numero:    text('numero'),
  paymentId: text('payment_id'),
  valor:     text('valor'),
  origem:    text('origem'),   // 'manual' (super admin) | 'automatico' (job)
  sucesso:   boolean('sucesso').default(false),
  wamid:     text('wamid'),    // id da mensagem na Meta, quando saiu
  erro:      text('erro'),
  enviadoEm: timestamp('enviado_em').defaultNow(),
});

// Pagina publica de pagamento de uma fatura, enderecada por token.
//
// Existe por causa de um limite do WhatsApp: nao da para copiar um pedaco do
// texto de uma mensagem. Com o codigo PIX no corpo do lembrete, o cliente que
// segurava o balao copiava a mensagem inteira e colava lixo no app do banco.
// O template passou a levar um botao apontando para /p/<token>, e e aqui que
// mora o que essa pagina mostra.
//
// Guarda uma copia dos dados da fatura em vez de consultar o SGP na hora: a
// pagina e aberta pelo cliente, sem autenticacao, e nao pode virar um caminho
// de fora para dentro do IXC (nem depender dele estar no ar para abrir).
export const faturaLinks = pgTable('fatura_links', {
  token:       text('token').primaryKey(),
  tenantId:    uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  tituloId:    text('titulo_id'),
  clienteNome: text('cliente_nome'),
  descricao:   text('descricao'),
  valor:       text('valor'),
  vencimento:  text('vencimento'), // AAAA-MM-DD, como vem do SGP
  codigoPix:   text('codigo_pix'),
  linkBoleto:  text('link_boleto'),
  aberturas:   integer('aberturas').default(0),
  criadoEm:    timestamp('criado_em').defaultNow(),
  expiraEm:    timestamp('expira_em'),
}, (t) => ({
  // O mesmo titulo recebe lembrete no D-1 e de novo no pos-vencimento. Sem
  // isso seriam dois tokens para a mesma fatura, e o primeiro link ficaria
  // com o PIX velho depois que o segundo atualizasse o valor corrigido.
  porTitulo: uniqueIndex('idx_fatura_link_titulo').on(t.tenantId, t.tituloId),
}));

// O que a Meta cobrou, na palavra dela.
//
// Desde 1/10/2026 ela cobra por mensagem: cada numero ganha 1.000 mensagens de
// servico gratis por mes e paga da 1.001 em diante. Nossa contagem de baloes na
// tabela `mensagens` nao serve para isso — ela nao sabe o que entrou na cota, o
// que foi template de utilidade (tarifa propria, fora da cota) nem o que a Meta
// simplesmente nao cobrou. Quem sabe e o objeto `pricing` que vem no webhook de
// status, e e ele que bate com a fatura.
//
// A chave e o wamid, com upsert: nao esta documentado (ou nao consegui ler) em
// qual status o `pricing` viaja, e ele pode chegar no 'sent' e de novo no
// 'delivered'. Sobrescrever a mesma linha deixa o contador certo nos dois casos;
// um contador incremental somaria duas vezes.
//
// O grao e o phone_number_id, nao o tenant: a cota e por numero, e um provedor
// com filiais tem varios (a Microdata tem cinco). Agregar por provedor daria
// uma cota onde existem cinco.
export const metaCobranca = pgTable('meta_cobranca', {
  wamid:         text('wamid').primaryKey(),
  phoneNumberId: text('phone_number_id').notNull(),
  categoria:     text('categoria'),  // service | utility | marketing | authentication
  tipo:          text('tipo'),       // regular (cobrada) | free_customer_service | free_entry_point | ...
  subtipo:       text('subtipo'),    // free_tier quando entrou nas 1.000 do mes
  cobravel:      boolean('cobravel'),
  entregue:      boolean('entregue').default(false),
  // O timestamp do status da Meta, nao o nosso relogio: a cota vira o mes no
  // fuso da conta de mensagens dela, e usar now() jogaria as mensagens da
  // virada no mes errado.
  statusEm:      timestamp('status_em'),
  atualizadoEm:  timestamp('atualizado_em').defaultNow(),
}, (t) => ({
  // O painel soma por numero e por mes; sem indice isso varre a tabela, que
  // cresce uma linha por mensagem enviada (~54 mil/mes hoje).
  porNumero: index('idx_meta_cobranca_numero').on(t.phoneNumberId, t.statusEm),
}));

// Registro de jornada do tecnico de campo.
//
// E controle interno do provedor, NAO ponto eletronico legal (REP-P da
// Portaria 671/2021). O REP-P exigiria registro do programa no INPI, AFD
// assinado com certificado ICP-Brasil do desenvolvedor e atestado tecnico
// assinado por pessoa fisica — obrigacoes que recairiam sobre quem escreve o
// software, nao sobre o provedor. A tela diz isso com todas as letras para
// ninguem achar que tem o que nao tem.
//
// Nada aqui e editado nem apagado. Correcao do escritorio entra como linha
// nova apontando para a original (ajusteDeId), com motivo e autor. Um registro
// de jornada que pode ser alterado em silencio nao serve nem para controle
// interno: a primeira duvida derruba a tabela inteira.
export const pontos = pgTable('pontos', {
  id:        uuid('id').primaryKey().defaultRandom(),
  tenantId:  uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  usuarioId: uuid('usuario_id').notNull().references(() => tenantUsers.id),
  // entrada | intervalo_inicio | intervalo_fim | saida
  tipo:      text('tipo').notNull(),
  // Relogio do servidor, nunca o do celular: a hora do aparelho e do
  // funcionario, e ele pode mudar.
  registradoEm: timestamp('registrado_em').defaultNow().notNull(),
  // Posicao no momento do clique, quando o tecnico deixa marcado. Nulo e
  // normal: recusa de permissao, GPS desligado ou sem sinal. Nunca e
  // rastreamento continuo — so o instante da batida.
  latitude:  text('latitude'),
  longitude: text('longitude'),
  // Correcao: aponta para o registro que esta sendo corrigido. Nulo nos
  // registros batidos pelo proprio tecnico.
  ajusteDeId: uuid('ajuste_de_id'),
  // Na linha de correcao, true quer dizer "desconsidere o original" sem por
  // nada no lugar (batida duplicada, por exemplo).
  anulado:   boolean('anulado').default(false),
  motivo:    text('motivo'),
  // Quem lancou. Nulo = o proprio tecnico apertou o botao; preenchido = o
  // escritorio lancou por ele. A diferenca precisa aparecer no espelho.
  autorId:   uuid('autor_id').references(() => tenantUsers.id),
  criadoEm:  timestamp('criado_em').defaultNow(),
}, (t) => ({
  porUsuario: index('idx_ponto_usuario').on(t.usuarioId, t.registradoEm),
}));

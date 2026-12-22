# Instalar a Torre com Ragnarok Offline 1.8.5 no Windows

1. Abra a [publicação para Windows](https://github.com/raphalincoln/CRowerRo/releases/tag/ragnarok-offline-v1.8.5).
   Baixe o instalador do Ragnarok Offline e o pacote `CRowerRo-Offline-Windows.zip`.
2. Instale e abra o Ragnarok Offline uma vez. No assistente, selecione a pasta de uma cópia autorizada do jogo com `data.grf`.
   Se a cópia tiver `rdata.grf` ou `BGM`, mantenha-os na pasta. Veja o [guia de configuração do Ragnarok Offline](https://github.com/Flux159/ragnarokoffline.app/tree/v1.8.5#getting-started).
3. Confirme que o servidor local chega à tela de login. Crie sua própria conta e personagem no jogo e confirme que consegue entrar no mapa. Feche o jogo.
4. Extraia o ZIP para uma pasta de sua escolha. Dentro dela, clique com o botão direito em `Preparar-Torre.ps1` e selecione **Executar com PowerShell**.
   O script instala a extensão e atualiza os arquivos do cliente web usado pelo aplicativo Windows. A instalação foi preparada para a versão 1.8.5.
5. Abra [a Torre local](http://127.0.0.1:5174/). Selecione **Ragnarok Offline**, crie um perfil com sua conta local e o nome ou slot do personagem.
   Escolha o perfil e clique em **OK · abrir jogo**. Aguarde a confirmação de entrada no mapa no Fluxo de Eventos.
6. Abra **Configurações de caça** e configure o destino. Em **Controle de monstros**, ajuste as regras do mapa antes de iniciar a caça.
   Quando aparecer **Configurações pendentes**, clique para comparar os valores. Feche o Ragnarok Offline e encerre `crowerro-core.exe` no Gerenciador de Tarefas.
   Execute `Preparar-Torre.ps1` novamente e abra o perfil.

O pacote inclui a Torre para Windows x64, a extensão e a compilação do cliente web com o código-fonte correspondente. Cada instalação cria seus próprios perfis e saves. A Torre guarda a senha do perfil de teste em texto puro no computador.

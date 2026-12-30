import type { Dictionary } from '..';

export const guide: Dictionary = {
  // Around the steps
  'Back to the guide': '回到引导',
  'Do it later': '以后再说',
  Next: '下一步',
  'Show the guide': '再看一遍引导',
  'Skip the guide': '跳过引导',
  'Start working': '开始使用',
  'Step {n} of {total}': '第 {n} 步，共 {total} 步',
  // Welcome
  'Welcome to Crew': '欢迎使用 Crew',
  'A team of AI bots that build web pages with you, on your own computer. You say what you want; they split the work, do it, and show you the result.':
    '一支和你一起做网页的 AI 团队，就在你自己的电脑上。你说想要什么，它们分工去做，再把结果给你看。',
  'Setting up takes about two minutes: connect a model, choose a project, and have a look around.': '设置大约两分钟：连接模型、选一个项目，再看看界面。',
  'Could not change the language': '没能切换语言',
  'Change the language?': '切换语言？',
  'The page loads again for it. Save changes on this page first: the ones not saved are lost.': '页面会重新加载。请先保存这一页的改动，没保存的会丢失。',
  Change: '切换',
  'This browser did not keep the choice': '这个浏览器没能记住你的选择',
  'Its storage is full or blocked, so the page stays in this language.': '它的存储空间满了或被禁用，所以页面仍是现在的语言。',
  // Connect
  'Connect a model': '连接模型',
  'Bots need a model to think with. Use the Claude subscription you already have, an API key, or another provider.': '机器人要靠模型来思考。可以用你已有的 Claude 订阅、API key，或其他服务商。',
  'A model is connected. Your bots can start working.': '模型已连接，机器人可以开始工作了。',
  'Use another account or model provider': '换一个账号或服务商',
  'The model is connected': '模型已连接',
  'Finish signing in in the terminal': '请在终端里完成登录',
  'Crew notices by itself when you are signed in.': '登录好了 Crew 会自动发现。',
  // Project
  'Choose a project': '选一个项目',
  'A project is a folder on your computer. Bots do their work in it, and the page on the right shows it live.': '项目就是你电脑上的一个文件夹。机器人在里面干活，右边会实时显示网页效果。',
  'This chat works in <b>{name}</b> now.': '这个对话现在使用的项目：<b>{name}</b>',
  'Open my own folder, or create a project': '打开我自己的文件夹，或新建项目',
  'Not sure? Go on with the sample project. You can add your own at any time.': '还没想好？先用示例项目就行，之后随时可以添加自己的。',
  // The look around
  'Who you talk to': '和谁聊',
  'The group chat is your whole team: the lead splits the work and hands it out. Talk to one bot alone in its own chat.':
    '群聊里是整个团队：负责人会拆解任务、分给大家。想单独找某个机器人，就点它自己的对话。',
  'Say what you want': '说你想要什么',
  'Plain words are enough. {at} calls a teammate, {slash} runs a skill, and you can paste a screenshot.': '像平时说话一样就行。输入 {at} 可以叫上某个队友，{slash} 可以使用技能，也可以直接粘贴截图。',
  'How much they may do alone': '它们能自己做到哪一步',
  'Bots edit files by themselves, and ask you before they run commands that could change something. You can make this stricter or looser here at any time.':
    '机器人会自己改文件，运行可能带来改动的命令前先问你。想管得更严或更松，随时在这里调。',
  'See the result, and undo edits': '看结果，也能撤回修改',
  'The live page, the files, a terminal and every change are here. What bots edited directly can be put back with one click; what a command changed, not always.':
    '实时网页、文件、终端和每一处改动都在这里。机器人直接编辑的文件可以一键撤回；命令改动的文件不一定能恢复。',
};

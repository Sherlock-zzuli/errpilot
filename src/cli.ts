#!/usr/bin/env node
import { Command } from 'commander';

const program = new Command();

program
  .name('ep')
  .description(
    'An AI-powered CLI debugging agent that captures terminal errors, inspects project context, and proposes safe fixes.',
  )
  .version('0.1.0');

program.action(() => {
  program.outputHelp();
});

program.parse();

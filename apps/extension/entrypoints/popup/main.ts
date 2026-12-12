import { mount } from 'svelte';
import App from '@/lib/ui/App.svelte';
import '@/lib/ui/style.css';

mount(App, { target: document.getElementById('app')! });

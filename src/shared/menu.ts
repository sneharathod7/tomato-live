export interface MenuItem {
  id: string;
  name: string;
  price: number;
}

export const DEFAULT_MENU: MenuItem[] = [
  { id: 'margherita', name: 'Margherita Pizza', price: 249 },
  { id: 'biryani', name: 'Veg Biryani', price: 199 },
  { id: 'dosa', name: 'Masala Dosa', price: 120 },
  { id: 'paneer-wrap', name: 'Paneer Wrap', price: 159 },
  { id: 'lassi', name: 'Sweet Lassi', price: 80 },
];

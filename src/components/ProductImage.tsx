import { Package } from 'lucide-react';
import type { Product } from '../types/erp';

interface ProductImageProps {
  product: Product;
  localSrc?: string;
  className?: string;
  iconClassName?: string;
}

export function ProductImage({
  product,
  localSrc,
  className = 'w-full h-full object-cover',
  iconClassName = 'w-6 h-6 text-slate-300',
}: ProductImageProps) {
  const src = localSrc || product.imageUrl;
  if (!src) {
    return <Package className={iconClassName} />;
  }
  return (
    <img
      src={src}
      alt={product.name}
      referrerPolicy="no-referrer"
      className={className}
    />
  );
}

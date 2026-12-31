<?php

namespace App\Entity;

use App\Repository\OrderRepository;
use Doctrine\Common\Collections\Collection;
use Doctrine\DBAL\Types\Types;
use Doctrine\ORM\Mapping as ORM;

#[ORM\Entity(repositoryClass: OrderRepository::class)]
#[ORM\Table(name: 'shop_order', uniqueConstraints: [new ORM\UniqueConstraint(name: 'uniq_number', columns: ['number'])])]
#[ORM\Index(name: 'idx_state', columns: ['state'])]
class Order
{
    use Timestamps;

    #[ORM\Id]
    #[ORM\GeneratedValue]
    #[ORM\Column]
    private ?int $id = null;

    #[ORM\Column(length: 32, unique: true)]
    private string $number;

    #[ORM\Column(type: Types::STRING, nullable: true)]
    private $state;

    #[ORM\ManyToOne(inversedBy: 'orders')]
    #[ORM\JoinColumn(nullable: false)]
    private ?Customer $customer = null;

    #[ORM\OneToMany(targetEntity: Line::class, mappedBy: 'order', orphanRemoval: true)]
    private Collection $lines;

    private string $notMapped;

    public function __construct(#[ORM\Column] private bool $paid = false)
    {
    }
}
